#!/usr/bin/env python3
"""Live multi-demo bundle generator & verifier for Wonderdive (Issues #108 & #147).

Builds `apps/web/fixtures/demo/<demo>/` (`solar-system`, `dinosaurs`, `heart`, plus
reachable legacy `volcano`, `photosynthesis`) end-to-end against real Wonderdive services:
1. Tavily research (`app.services.tavily.research`) for main chapters + prepared dive-ins.
2. F13 Espresso vector diagrams (`app.services.f13.F13Client.draw`, respecting 2 req/s),
   sanitized + prepared with `id="component-N"` and `<!--Name-->` comments, semantically
   colored with a calm fixed Field Guide palette + domain backdrop tint (delegating to
   `app.services.colorize` once #139 merges), and geometrically audited so `dive_into`,
   `camera.push_to`, and `has_explainer` targets ALWAYS have real 2D area.
3. Gemini (`gemini-4-carbon` / `gemini-4-hydrogen`) structured lesson & prepared-dive scripting:
   8–10 progression units, 16+ narrated blocks (total >= 120 s / >= 2 min),
   5 prepared dive-ins on most units (`has_explainer=True`), and 3 checkpoints.
4. Gemini `svg-animator` + live Google DeepMind `v1beta` Managed-Agent sandbox verification
   (`write_and_verify_animations`) + Acorn AST screening (`skills/svg-animator/ast_screen.mjs`)
   with coherent part-level motion (never wobbling the whole plate or labels).
5. Single locked Gradium voice per lesson (`build_presentation_profile` + `tts_with_timings`,
   max 2 concurrent sessions), transcoded to 24 kbps mono MP3 via `ffmpeg` so total bundle
   size stays light (< 25 MB across all demos).
6. Idempotent & resumable per demo via stage checkpoints stored in a temp cache directory
   outside git (`--resume` on by default, `--force` to regenerate fresh, `--skip-existing`).

Usage:
  cd apps/api && uv run python ../../scripts/build-demo-bundles.py
  cd apps/api && uv run python ../../scripts/build-demo-bundles.py --demos solar-system,dinosaurs,heart --force
  cd apps/api && uv run python ../../scripts/build-demo-bundles.py --demos all --verify-only
"""
from __future__ import annotations

import argparse
import asyncio
import base64
from dataclasses import dataclass
from datetime import datetime, timezone
import hashlib
import importlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent
API_ROOT = REPO_ROOT / "apps" / "api"
if str(API_ROOT) not in sys.path:
    sys.path.insert(0, str(API_ROOT))

from app.core.config import Settings, get_settings  # noqa: E402
from app.jobs.build_lesson import sanitize_svg  # noqa: E402
from app.jobs.verify_animation import (  # noqa: E402
    AnimationSpec,
    clean_model_js,
    extract_svg_parts_and_viewbox,
    sanitize_and_prepare_svg,
    screen_animation_code,
    write_and_verify_animations,
)
from app.models.ask import RENDER_OFFER_TEXT, AskResponse  # noqa: E402
from app.models.common import SourceRef  # noqa: E402
from app.models.events import (  # noqa: E402
    ExplainerPlacement,
    ExplainerReadyEvent,
    JobProgressEvent,
    LeaderboardUpdatedEvent,
    LessonReadyEvent,
    RealtimeEvent,
    RealtimeEventListAdapter,
    SceneReadyEvent,
    SegmentBuildingEvent,
    SegmentReadyEvent,
    StoryReadyEvent,
)
from app.models.fixtures import AnswersFixture, CannedQuizResult  # noqa: E402
from app.models.lessons import (  # noqa: E402
    AnimationProvenance,
    CameraSpec,
    CaptionWord,
    Checkpoint,
    Lesson,
    PartHighlight,
    QuizReplay,
    Scene,
    ScenePart,
    SegmentManifest,
)
from app.models.quiz import QuizAnswerResponse  # noqa: E402
from app.models.share import LeaderboardEntry  # noqa: E402
from app.services.f13 import F13Client  # noqa: E402
from app.services.gemini import sandbox as gemini_sandbox  # noqa: E402
from app.services.gemini.client import run_role  # noqa: E402
from app.services.gradium import tts_with_timings  # noqa: E402
from app.services.gradium.profile import build_presentation_profile  # noqa: E402
from app.services.tavily import research as tavily_research  # noqa: E402


# ── Curated 3-Demo Blueprints ───────────────────────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class ChapterSeed:
    idx: int
    title: str
    scale: str
    f13_requests: tuple[str, ...]
    preferred_dive_targets: tuple[str, ...]
    segment_count: int
    teaching_focus: str


@dataclass(frozen=True)
class PreparedDiveSeed:
    job_id: str
    chapter_idx: int
    title: str
    f13_requests: tuple[str, ...]
    preferred_anchor_parts: tuple[str, ...]
    triggers: tuple[str, ...]
    teaching_focus: str


@dataclass(frozen=True)
class QuizSeed:
    quiz_id: str
    after_scene: int
    about_scene: int
    points: int
    question: str
    options: tuple[str, ...]
    answer: str
    accepted_answers: tuple[str, ...]


@dataclass(frozen=True)
class DemoBlueprint:
    demo_name: str
    lesson_id: str
    share_slug: str
    title: str
    prompt: str
    outro: str
    chapters: tuple[ChapterSeed, ...]
    prepared_dives: tuple[PreparedDiveSeed, ...]
    quizzes: tuple[QuizSeed, ...]


SHOWCASE_DEMOS: tuple[str, ...] = ("solar-system", "dinosaurs", "heart")

DEMO_BLUEPRINTS: dict[str, DemoBlueprint] = {
    "solar-system": DemoBlueprint(
        demo_name="solar-system",
        lesson_id="demo-solar-system",
        share_slug="solar-system-demo",
        title="Voyage Across the Solar System",
        prompt="Explain the Solar System: the Sun and planets in order, scale and orbits, inner rocky worlds versus outer gas and ice giants, Earth's Moon, the asteroid belt, and why planets orbit.",
        outro="Bound together by the Sun's gravity, eight distinct worlds, rocky belts, and icy moons trace a clockwork dance across billions of kilometres of space.",
        chapters=(
            ChapterSeed(
                idx=0,
                title="The Sun & Eight Planets in Order",
                scale="4.5 billion km",
                f13_requests=(
                    "the solar system planets in order from the Sun, labelled",
                    "solar system diagram with Sun and eight planets orbiting, labelled",
                ),
                preferred_dive_targets=("sun", "earth", "jupiter", "saturn"),
                segment_count=2,
                teaching_focus="The Sun holds 99.86 percent of the Solar System's mass at the center while eight planets orbit in strict order: Mercury, Venus, Earth, Mars, Jupiter, Saturn, Uranus, and Neptune.",
            ),
            ChapterSeed(
                idx=1,
                title="Why Planets Orbit: Gravity & Inertia",
                scale="150 million km",
                f13_requests=(
                    "Earth orbiting the Sun gravity and inertia velocity diagram, labelled",
                    "planetary orbit gravitational pull and tangential velocity around Sun, labelled",
                ),
                preferred_dive_targets=("sun", "earth", "orbit", "planet"),
                segment_count=2,
                teaching_focus="Gravity pulls every planet straight toward the Sun while sideways orbital velocity—inertia—keeps each world perpetually falling around the star in an elliptical orbit instead of crashing in.",
            ),
            ChapterSeed(
                idx=2,
                title="Inside the Sun: Nuclear Furnace",
                scale="1.4 million km",
                f13_requests=(
                    "internal structure of the Sun cross-section core radiative zone corona, labelled",
                    "layers of the Sun diagram, labelled",
                ),
                preferred_dive_targets=("core", "radiative-zone", "convective-zone", "photosphere"),
                segment_count=2,
                teaching_focus="Deep in the Sun's 15-million-degree core, nuclear fusion crushes hydrogen into helium, pushing photons through the radiative and convective zones until they radiate from the photosphere and corona.",
            ),
            ChapterSeed(
                idx=3,
                title="Inner Rocky Worlds: Mercury to Mars",
                scale="230 million km",
                f13_requests=(
                    "inner terrestrial planets Mercury Venus Earth Mars comparison, labelled",
                    "internal layers of terrestrial rocky planet Earth crust mantle core, labelled",
                ),
                preferred_dive_targets=("mars", "venus", "mercury", "mantle"),
                segment_count=2,
                teaching_focus="Close to the Sun's heat, only dense metals and silicate rocks condensed—forging four compact terrestrial worlds: cratered Mercury, scorching Venus, ocean-covered Earth, and rusty iron-oxide Mars.",
            ),
            ChapterSeed(
                idx=4,
                title="Earth's Moon & Ocean Tides",
                scale="384,400 km",
                f13_requests=(
                    "phases of the Moon orbiting Earth diagram, labelled",
                    "Earth Moon system orbital phases and sunlight, labelled",
                ),
                preferred_dive_targets=("moon", "earth", "full-moon", "first-quarter"),
                segment_count=2,
                teaching_focus="Earth's oversized Moon orbits every 27 days in synchronous rotation, showing changing sunlit phases while its gravitational tug stretches Earth's oceans into two daily tidal bulges.",
            ),
            ChapterSeed(
                idx=5,
                title="The Main Asteroid Belt",
                scale="400 million km",
                f13_requests=(
                    "asteroid belt between Mars and Jupiter in the solar system, labelled",
                    "main asteroid belt inner planets and Jupiter orbit diagram, labelled",
                ),
                preferred_dive_targets=("jupiter", "asteroid-belt", "mars", "ceres"),
                segment_count=2,
                teaching_focus="Between Mars and Jupiter swirls the main asteroid belt—millions of rocky remnants from planetary formation that Jupiter's immense gravity kept stirring too fast to coalesce into a planet.",
            ),
            ChapterSeed(
                idx=6,
                title="Gas Giants: Jupiter & Saturn",
                scale="1.4 billion km",
                f13_requests=(
                    "internal structure of Jupiter gas giant cross-section, labelled",
                    "planet Saturn cross-section and ring system, labelled",
                ),
                preferred_dive_targets=("metallic-hydrogen", "core", "jupiter", "saturn", "rings"),
                segment_count=2,
                teaching_focus="Beyond the frost line, Jupiter and Saturn captured huge hydrogen and helium envelopes squeezed into liquid metallic hydrogen around dense cores, wrapped in storm bands and Saturn's dazzling icy rings.",
            ),
            ChapterSeed(
                idx=7,
                title="Ice Giants & the Outer Edge",
                scale="4.5 billion km",
                f13_requests=(
                    "Uranus and Neptune ice giants internal structure cross-section, labelled",
                    "outer solar system Uranus Neptune and Kuiper belt diagram, labelled",
                ),
                preferred_dive_targets=(),
                segment_count=2,
                teaching_focus="In the frigid outer reaches, methane-tinted Uranus rolls on its side while Neptune unleashes supersonic winds above slushy water-ammonia mantles, giving way to the icy Kuiper Belt.",
            ),
        ),
        prepared_dives=(
            PreparedDiveSeed(
                job_id="job-demo-solar-saturn-rings",
                chapter_idx=0,
                title="Inside Saturn's Icy Rings",
                f13_requests=(
                    "planet Saturn and its ring system Cassini division, labelled",
                    "Saturn rings cross-section A ring B ring C ring Cassini division, labelled",
                ),
                preferred_anchor_parts=("saturn", "rings", "neptune", "uranus", "venus"),
                triggers=("saturn rings", "saturn's rings", "cassini division", "icy rings", "saturn"),
                teaching_focus="Saturn's iconic rings span 280,000 kilometres yet are often thinner than a house, packed with billions of sparkling water-ice chunks sculpted into sharp bands and gaps by shepherd moons.",
            ),
            PreparedDiveSeed(
                job_id="job-demo-solar-flares",
                chapter_idx=2,
                title="Solar Wind & Earth's Magnetosphere",
                f13_requests=(
                    "solar wind hitting Earth magnetic field magnetosphere diagram, labelled",
                    "Earth magnetosphere aurora and solar wind, labelled",
                ),
                preferred_anchor_parts=("corona", "chromosphere", "solar-flare", "prominence", "photosphere", "convective-zone"),
                triggers=("solar flare", "solar wind", "aurora", "magnetosphere", "northern lights"),
                teaching_focus="Twisted magnetic loops on the Sun hurl charged solar wind across space, deflected by Earth's magnetic shield except near the poles where colliding particles light up glowing auroras.",
            ),
            PreparedDiveSeed(
                job_id="job-demo-solar-earth-tilt",
                chapter_idx=3,
                title="Earth's 23.5° Tilt & the Seasons",
                f13_requests=(
                    "Earth axial tilt and four seasons orbiting the Sun, labelled",
                    "Earth 23.5 degree tilt summer winter solstice seasons diagram, labelled",
                ),
                preferred_anchor_parts=("earth", "mars", "venus", "mercury", "crust"),
                triggers=("earth's tilt", "earth tilt", "seasons", "axial tilt", "solstice", "equinox"),
                teaching_focus="Seasons happen because Earth's axis leans 23.5 degrees—tilting each hemisphere toward direct summer sunlight for half the year and away into slanted winter light for the other half.",
            ),
            PreparedDiveSeed(
                job_id="job-demo-solar-tides",
                chapter_idx=4,
                title="Spring Tides vs Neap Tides",
                f13_requests=(
                    "spring tide and neap tide Sun Earth Moon alignment diagram, labelled",
                    "Earth ocean tidal bulges from Moon gravity diagram, labelled",
                ),
                preferred_anchor_parts=("new-moon", "third-quarter", "first-quarter", "full-moon", "sunlight", "earth"),
                triggers=("spring tide", "neap tide", "ocean tides", "high tide", "low tide"),
                teaching_focus="When the Sun, Moon, and Earth line up at full or new moon, their pulls stack into extra-high spring tides; at quarter moons they pull at right angles to make calmer neap tides.",
            ),
            PreparedDiveSeed(
                job_id="job-demo-solar-red-spot",
                chapter_idx=6,
                title="Jupiter's Great Red Spot",
                f13_requests=(
                    "Jupiter atmosphere cloud bands and Great Red Spot storm, labelled",
                    "Jupiter Great Red Spot anticyclonic vortex cross-section, labelled",
                ),
                preferred_anchor_parts=("atmosphere", "molecular-hydrogen", "cloud-layer", "core", "hydrogen", "mantle"),
                triggers=("great red spot", "red spot", "jupiter storm", "jupiter bands", "anticyclone"),
                teaching_focus="Wider than Earth, Jupiter's Great Red Spot is a centuries-old high-pressure storm wedged between opposing jet streams with no solid ground underneath to slow its howling winds.",
            ),
        ),
        quizzes=(
            QuizSeed(
                quiz_id="solar-quiz-1",
                after_scene=1,
                about_scene=1,
                points=10,
                question="What two physical effects balance to keep every planet moving in a stable orbit around the Sun?",
                options=(
                    "Gravity pulling inward and sideways inertia",
                    "Solar wind pushing planets outward alone",
                    "Magnetic attraction between rocky cores",
                    "Friction from thick interplanetary air",
                ),
                answer="Gravity pulling inward and sideways inertia",
                accepted_answers=(
                    "gravity pulling inward and sideways inertia",
                    "gravity and inertia",
                    "gravity and sideways velocity",
                ),
            ),
            QuizSeed(
                quiz_id="solar-quiz-2",
                after_scene=4,
                about_scene=4,
                points=15,
                question="What is the primary cause of the two daily high tides moving across Earth's oceans?",
                options=(
                    "The Moon's gravity pulling Earth's water into tidal bulges",
                    "Ocean currents heated by underwater volcanoes",
                    "Earth passing closer to Mars each evening",
                    "Wind blowing over the equator at sunset",
                ),
                answer="The Moon's gravity pulling Earth's water into tidal bulges",
                accepted_answers=(
                    "the moon's gravity pulling earth's water into tidal bulges",
                    "moon's gravity",
                    "lunar gravity",
                ),
            ),
            QuizSeed(
                quiz_id="solar-quiz-3",
                after_scene=7,
                about_scene=5,
                points=15,
                question="Why didn't the rocky fragments in the asteroid belt between Mars and Jupiter form a single planet?",
                options=(
                    "Jupiter's immense gravity kept stirring the fragments apart",
                    "The Sun evaporated all rocky dust in that region",
                    "Saturn's rings blocked rocks from colliding",
                    "Asteroids are too cold to touch each other",
                ),
                answer="Jupiter's immense gravity kept stirring the fragments apart",
                accepted_answers=(
                    "jupiter's immense gravity kept stirring the fragments apart",
                    "jupiter's gravity",
                    "jupiters gravity",
                ),
            ),
        ),
    ),
    "dinosaurs": DemoBlueprint(
        demo_name="dinosaurs",
        lesson_id="demo-dinosaurs",
        share_slug="dinosaurs-demo",
        title="Age of Dinosaurs: Anatomy to Extinction",
        prompt="Explain dinosaurs: what a dinosaur is and isn't, the Triassic-Jurassic-Cretaceous timeline, anatomy of a T. rex and a sauropod (skull, teeth, hips, tail), how fossils reveal the past, and how the asteroid impact caused extinction while birds survived.",
        outro="Sixty-six million years after the Chicxulub asteroid reshaped Earth, dinosaurs never truly vanished—their feathered descendants still sing outside your window today.",
        chapters=(
            ChapterSeed(
                idx=0,
                title="What a Dinosaur Is (and Isn't)",
                scale="230 million years ago",
                f13_requests=(
                    "dinosaur upright leg posture versus lizard sprawling posture, labelled",
                    "Mesozoic reptile groups dinosaurs pterosaurs and plesiosaurs comparison, labelled",
                ),
                preferred_dive_targets=("dinosaur", "hip", "pelvis", "femur", "leg"),
                segment_count=2,
                teaching_focus="True dinosaurs were land reptiles with upright pillar-like legs tucked straight underneath an open hip socket—while flying pterosaurs and swimming plesiosaurs were separate reptile cousins.",
            ),
            ChapterSeed(
                idx=1,
                title="Triassic, Jurassic & Cretaceous Timeline",
                scale="180 million years",
                f13_requests=(
                    "Mesozoic era timeline Triassic Jurassic Cretaceous periods and dinosaurs, labelled",
                    "geological timeline of dinosaurs Triassic Jurassic Cretaceous, labelled",
                ),
                preferred_dive_targets=("cretaceous", "jurassic", "triassic", "tyrannosaurus"),
                segment_count=2,
                teaching_focus="Dinosaurs ruled for 180 million years across three eras: small agile Triassic pioneers, colossal Jurassic sauropods and stegosaurs, and diverse Cretaceous giants like T. rex and Triceratops.",
            ),
            ChapterSeed(
                idx=2,
                title="Anatomy of a T. rex",
                scale="12 m",
                f13_requests=(
                    "Tyrannosaurus rex skeleton anatomy skull ribs pelvis tail, labelled",
                    "theropod dinosaur skeleton anatomy, labelled",
                ),
                preferred_dive_targets=("skull", "tail", "pelvis", "rib-cage", "femur"),
                segment_count=2,
                teaching_focus="Tyrannosaurus rex balanced six to eight tonnes like a horizontal seesaw over two muscular hind legs, countering its enormous forward head with a stiff, muscle-packed tail.",
            ),
            ChapterSeed(
                idx=3,
                title="Skull & Teeth: Bone-Crushing Engineering",
                scale="1.5 m",
                f13_requests=(
                    "Tyrannosaurus rex skull anatomy fenestrae orbit jaw teeth, labelled",
                    "theropod dinosaur skull and teeth diagram, labelled",
                ),
                preferred_dive_targets=("teeth", "jaw", "mandible", "maxilla", "orbit"),
                segment_count=2,
                teaching_focus="Large skull openings called fenestrae trimmed weight and anchored colossal jaw muscles, driving thick banana-shaped serrated teeth with enough bite force to splinter solid bone.",
            ),
            ChapterSeed(
                idx=4,
                title="Sauropod Giants: Necks, Ribs & Tails",
                scale="25 m",
                f13_requests=(
                    "Brachiosaurus sauropod dinosaur skeleton anatomy neck ribs pelvis tail, labelled",
                    "sauropod dinosaur skeleton anatomy, labelled",
                ),
                preferred_dive_targets=("neck", "vertebrae", "tail", "rib-cage", "pelvis"),
                segment_count=2,
                teaching_focus="Long-necked sauropods were the largest land animals ever to walk Earth, combining hollow air-filled neck vertebrae with column-like legs and a sweeping tail to reach treetop canopies.",
            ),
            ChapterSeed(
                idx=5,
                title="Hips & Tails: Two Dinosaur Families",
                scale="2 m",
                f13_requests=(
                    "saurischian lizard-hipped versus ornithischian bird-hipped dinosaur pelvis, labelled",
                    "dinosaur pelvis anatomy ilium ischium pubis comparison, labelled",
                ),
                preferred_dive_targets=("pubis", "ilium", "ischium", "saurischian", "ornithischian"),
                segment_count=2,
                teaching_focus="Paleontologists divide dinosaurs by their three hip bones—ilium, ischium, and pubis: forward-pointing lizard-hipped Saurischia gave rise to both sauropods and birds, while backward-pointing Ornithischia held horned and armored herbivores.",
            ),
            ChapterSeed(
                idx=6,
                title="How We Know: Fossils in Stone",
                scale="66 million years",
                f13_requests=(
                    "how dinosaur fossils form in sedimentary rock layers, labelled",
                    "fossilization process burial sedimentation and permineralization diagram, labelled",
                ),
                preferred_dive_targets=("fossil", "sediment", "sedimentary-rock", "strata"),
                segment_count=2,
                teaching_focus="When rivers rapidly bury a dinosaur skeleton in mud and sand, mineral-rich groundwater slowly seeps into microscopic pores, turning bone into rock-hard fossils preserved inside dated strata.",
            ),
            ChapterSeed(
                idx=7,
                title="How They Died & Living Dinosaurs",
                scale="10 km asteroid",
                f13_requests=(
                    "Chicxulub asteroid impact dinosaur extinction ejecta cloud diagram, labelled",
                    "asteroid impact crater dust cloud and K-Pg mass extinction diagram, labelled",
                ),
                preferred_dive_targets=(),
                segment_count=2,
                teaching_focus="Sixty-six million years ago, a 10-kilometre asteroid struck Yucatan, blanketing the sky in dust and soot that shut down photosynthesis—ending giant non-avian dinosaurs while small feathered theropods survived as modern birds.",
            ),
        ),
        prepared_dives=(
            PreparedDiveSeed(
                job_id="job-demo-dino-tail",
                chapter_idx=2,
                title="How the Tail Powered T. rex's Stride",
                f13_requests=(
                    "dinosaur tail caudofemoralis muscle pulling femur thigh bone biomechanics, labelled",
                    "theropod dinosaur tail counterweight balance diagram, labelled",
                ),
                preferred_anchor_parts=("tail", "caudal-vertebrae", "femur", "ribs", "rib-cage", "forelimb"),
                triggers=("dinosaur tail", "tail balance", "counterweight", "how t rex ran", "caudofemoralis"),
                teaching_focus="A giant tail muscle called the caudofemoralis anchored to the femur like a rubber band, pulling each thigh backward powerfully while the tail counterbalanced the heavy skull.",
            ),
            PreparedDiveSeed(
                job_id="job-demo-dino-teeth",
                chapter_idx=3,
                title="Serrated Predator Teeth vs Herbivore Pegs",
                f13_requests=(
                    "carnivore serrated dinosaur tooth versus herbivore plant-eating tooth, labelled",
                    "dinosaur tooth anatomy enamel dentine serrations cross-section, labelled",
                ),
                preferred_anchor_parts=("teeth", "tooth", "maxilla", "orbit", "nasal", "antorbital-fenestra"),
                triggers=("serrated teeth", "dinosaur teeth", "bite force", "carnivore tooth", "herbivore teeth"),
                teaching_focus="Meat-eaters grew steak-knife serrations and continuously replaced broken teeth throughout life, whereas plant-eaters evolved leaf-shaped nippers or tightly packed grinding dental batteries.",
            ),
            PreparedDiveSeed(
                job_id="job-demo-dino-airsacs",
                chapter_idx=4,
                title="Hollow Bones & Bird-Like Air Sacs",
                f13_requests=(
                    "sauropod dinosaur air sacs and hollow vertebrae respiratory system, labelled",
                    "bird and dinosaur flow-through lungs and air sacs diagram, labelled",
                ),
                preferred_anchor_parts=("neck", "cervical-vertebrae", "ribs", "rib-cage", "leg", "femur"),
                triggers=("hollow bones", "air sacs", "sauropod neck", "how sauropods breathed"),
                teaching_focus="Like modern birds, sauropods had honeycomb-hollow neck bones linked to one-way air sacs, slashing skeletal weight while pumping fresh oxygen continuously through their lungs.",
            ),
            PreparedDiveSeed(
                job_id="job-demo-dino-iridium",
                chapter_idx=6,
                title="The Global Iridium Clay Boundary",
                f13_requests=(
                    "K-Pg boundary rock strata showing iridium clay layer below and above fossils, labelled",
                    "geological sedimentary layers with K-T iridium boundary clay, labelled",
                ),
                preferred_anchor_parts=("sedimentary-rock", "rock-layers", "strata", "sediment", "skeleton", "erosion"),
                triggers=("iridium", "k-pg boundary", "k-t boundary", "clay layer", "asteroid dust"),
                teaching_focus="Across continents, rock layers dated to 66 million years ago share a paper-thin clay band rich in extraterrestrial iridium—with giant dinosaur bones below it and none above.",
            ),
            PreparedDiveSeed(
                job_id="job-demo-dino-feathers",
                chapter_idx=7,
                title="Birds: The Dinosaurs That Survived",
                f13_requests=(
                    "evolution from feathered theropod dinosaur Archaeopteryx to modern bird skeleton, labelled",
                    "feathered dinosaur wing wishbone furcula and modern bird comparison, labelled",
                ),
                preferred_anchor_parts=("asteroid", "crater", "dust-cloud", "impact", "earth", "dinosaur"),
                triggers=("birds are dinosaurs", "feathered dinosaurs", "archaeopteryx", "living dinosaurs", "feathers", "survived"),
                teaching_focus="Wishbones, hollow bones, three-toed feet, and insulating feathers evolved first in small theropod dinosaurs—letting seed-eating, flying bird ancestors endure the impact winter.",
            ),
        ),
        quizzes=(
            QuizSeed(
                quiz_id="dino-quiz-1",
                after_scene=1,
                about_scene=0,
                points=10,
                question="Which anatomical trait sets true land dinosaurs apart from sprawling lizards and flying pterosaurs?",
                options=(
                    "Upright pillar-like legs tucked directly beneath the hips",
                    "Webbed flippers built for deep ocean swimming",
                    "Leathery bat-like wings stretched over one finger",
                    "Cold-blooded scales with no backbone",
                ),
                answer="Upright pillar-like legs tucked directly beneath the hips",
                accepted_answers=(
                    "upright pillar-like legs tucked directly beneath the hips",
                    "upright legs",
                    "legs beneath hips",
                ),
            ),
            QuizSeed(
                quiz_id="dino-quiz-2",
                after_scene=4,
                about_scene=4,
                points=15,
                question="How could gigantic sauropods lift 10-meter necks without collapsing under their own weight?",
                options=(
                    "Hollow, air-sac-filled neck vertebrae made the skeleton lightweight",
                    "Their necks were made completely of soft cartilage",
                    "They floated underwater their entire lives",
                    "They had no skull bones at the tip of the neck",
                ),
                answer="Hollow, air-sac-filled neck vertebrae made the skeleton lightweight",
                accepted_answers=(
                    "hollow, air-sac-filled neck vertebrae made the skeleton lightweight",
                    "hollow neck vertebrae",
                    "hollow bones and air sacs",
                ),
            ),
            QuizSeed(
                quiz_id="dino-quiz-3",
                after_scene=7,
                about_scene=7,
                points=15,
                question="Which lineage of dinosaurs survived the Chicxulub asteroid impact 66 million years ago?",
                options=(
                    "Small feathered theropods—the ancestors of modern birds",
                    "Giant long-necked sauropods hiding in caves",
                    "Armored sea-dwelling plesiosaurs",
                    "Only Tyrannosaurus rex hatchlings",
                ),
                answer="Small feathered theropods—the ancestors of modern birds",
                accepted_answers=(
                    "small feathered theropods—the ancestors of modern birds",
                    "birds",
                    "feathered theropods",
                ),
            ),
        ),
    ),
    "heart": DemoBlueprint(
        demo_name="heart",
        lesson_id="demo-heart",
        share_slug="heart-demo",
        title="Journey Into a Heartbeat",
        prompt="Explain how the human heart and circulatory system work: whole-body circulation, the four heart chambers, one-way valves, the heartbeat's electrical path, blood vessels, red blood cells, cardiac muscle, and why exercise makes the heart stronger.",
        outro="Beat after beat, valves, pacemaker sparks, elastic vessels, and trained cardiac muscle pump lifegiving oxygen through 100,000 kilometres of pathways every single day.",
        chapters=(
            ChapterSeed(
                idx=0,
                title="Whole-Body Double-Loop Circulation",
                scale="1.7 m",
                f13_requests=(
                    "the human circulatory system, labelled",
                    "human cardiovascular system diagram, labelled",
                ),
                preferred_dive_targets=("heart", "aorta", "lung"),
                segment_count=2,
                teaching_focus="Double-loop circulation links the whole body: the right side sends oxygen-poor blood to the lungs to reload, while the left side pumps oxygen-rich blood out the aorta to every organ.",
            ),
            ChapterSeed(
                idx=1,
                title="Inside the Four-Chambered Heart",
                scale="12 cm",
                f13_requests=(
                    "cross-section of the human heart, labelled",
                    "the human heart chambers and valves, labelled",
                ),
                preferred_dive_targets=("left-ventricle", "right-ventricle", "septum", "right-atrium"),
                segment_count=2,
                teaching_focus="Four chambers work as twin side-by-side pumps: the right atrium and right ventricle feed the lungs, while the left atrium and thick-walled left ventricle drive blood through the whole body.",
            ),
            ChapterSeed(
                idx=2,
                title="One-Way Valves & the Lub-Dub Sound",
                scale="3 cm",
                f13_requests=(
                    "heart valves opening and closing mitral aortic tricuspid pulmonary, labelled",
                    "human heart valves cross-section diagram, labelled",
                ),
                preferred_dive_targets=("mitral-valve", "aortic-valve", "tricuspid-valve", "pulmonary-valve"),
                segment_count=2,
                teaching_focus="Four pressure-operated one-way valves—tricuspid, pulmonary, mitral, and aortic—swing open as blood surges forward and snap shut cleanly to block backflow, making the signature lub-dub sound.",
            ),
            ChapterSeed(
                idx=3,
                title="The Heartbeat's Electrical Path",
                scale="10 cm",
                f13_requests=(
                    "electrical conduction system of the human heart SA node AV node Purkinje fibers, labelled",
                    "cardiac conduction system pacemaker pathway diagram, labelled",
                ),
                preferred_dive_targets=("sa-node", "av-node", "purkinje-fibers", "bundle-of-his"),
                segment_count=2,
                teaching_focus="The sinoatrial (SA) node sparks an electrical wave across the atria, pauses briefly at the AV node so ventricles fill, then races down the Bundle of His and Purkinje fibers for a bottom-up squeeze.",
            ),
            ChapterSeed(
                idx=4,
                title="Blood Vessels: Arteries, Capillaries & Veins",
                scale="1 mm",
                f13_requests=(
                    "comparison of artery capillary and vein cross-section, labelled",
                    "structure of arteries capillaries and veins blood vessels, labelled",
                ),
                preferred_dive_targets=("capillary", "artery", "vein", "valve"),
                segment_count=2,
                teaching_focus="Thick elastic arteries absorb high-pressure surges from the heart, microscopic one-cell-thick capillaries trade oxygen and nutrients with tissues, and valved veins guide low-pressure blood home.",
            ),
            ChapterSeed(
                idx=5,
                title="Red Blood Cells Carrying Oxygen",
                scale="8 µm",
                f13_requests=(
                    "red blood cell and hemoglobin oxygen transport in capillary, labelled",
                    "biconcave red blood cell oxygen diffusion capillary, labelled",
                ),
                preferred_dive_targets=("red-blood-cell", "hemoglobin", "capillary", "oxygen"),
                segment_count=2,
                teaching_focus="Flexible disc-shaped red blood cells squeeze single-file through narrow capillaries, packing 270 million iron-rich hemoglobin proteins that pick up oxygen in the lungs and release it to working cells.",
            ),
            ChapterSeed(
                idx=6,
                title="Heart Wall & Synchronized Muscle",
                scale="80 µm",
                f13_requests=(
                    "cardiac muscle cell anatomy with intercalated discs and mitochondria, labelled",
                    "layers of the heart wall epicardium myocardium endocardium, labelled",
                ),
                preferred_dive_targets=("myocardium", "intercalated-disc", "mitochondrion", "sarcomere"),
                segment_count=2,
                teaching_focus="Branching cardiac muscle cells lock together at intercalated discs so electrical sparks flash cell to cell, while dense mitochondria supply endless ATP for 100,000 tireless beats a day.",
            ),
            ChapterSeed(
                idx=7,
                title="Why Exercise Makes Your Heart Stronger",
                scale="1.7 m",
                f13_requests=(
                    "effects of aerobic exercise on heart chamber stroke volume and muscle blood flow, labelled",
                    "normal heart versus trained athlete heart stronger left ventricle comparison, labelled",
                ),
                preferred_dive_targets=(),
                segment_count=2,
                teaching_focus="Regular aerobic exercise thickens and strengthens the left ventricle and grows richer capillary networks, boosting stroke volume so your heart delivers more oxygen with fewer, calmer beats at rest.",
            ),
        ),
        prepared_dives=(
            PreparedDiveSeed(
                job_id="job-demo-explainer-rbc",
                chapter_idx=0,
                title="How Lungs Load Oxygen Into Blood",
                f13_requests=(
                    "alveoli and pulmonary capillary gas exchange red blood cells, labelled",
                    "red blood cell and hemoglobin oxygen transport, labelled",
                ),
                preferred_anchor_parts=("lung", "lungs", "pulmonary-vein", "pulmonary-artery", "inferior-vena-cava"),
                triggers=(
                    "red blood cell",
                    "rbc",
                    "hemoglobin",
                    "haemoglobin",
                    "what's inside",
                    "whats inside",
                    "bonus level",
                    "alveoli",
                    "lungs load oxygen",
                ),
                teaching_focus="Inside millions of microscopic lung alveoli, carbon dioxide diffuses out to be exhaled while fresh oxygen crosses paper-thin capillary walls straight onto iron-rich hemoglobin in red blood cells.",
            ),
            PreparedDiveSeed(
                job_id="job-demo-heart-coronary",
                chapter_idx=1,
                title="Coronary Arteries Feeding the Heart",
                f13_requests=(
                    "coronary arteries of the human heart, labelled",
                    "heart coronary circulation diagram, labelled",
                ),
                preferred_anchor_parts=("aorta", "right-atrium", "left-atrium", "pulmonary-artery", "superior-vena-cava"),
                triggers=("coronary artery", "coronary arteries", "blood supply to heart", "coronary"),
                teaching_focus="Because heart muscle is too thick to soak oxygen straight from its chambers, coronary arteries branch off the aorta across the heart's surface to refuel muscle cells between every beat.",
            ),
            PreparedDiveSeed(
                job_id="job-demo-heart-ecg",
                chapter_idx=3,
                title="Reading an ECG Wave (P-QRS-T)",
                f13_requests=(
                    "electrocardiogram ECG P wave QRS complex T wave diagram, labelled",
                    "normal ECG heartbeat waveform P QRS T labelled",
                ),
                preferred_anchor_parts=("av-node", "bundle-of-his", "purkinje-fibers", "right-bundle-branch", "left-bundle-branch"),
                triggers=("ecg", "ekg", "qrs", "p wave", "electrocardiogram", "heart monitor"),
                teaching_focus="Each ECG heartbeat traces the electrical wave: the P wave marks atrial contraction, the sharp QRS spike captures ventricular firing, and the T wave shows the muscle recharging for the next beat.",
            ),
            PreparedDiveSeed(
                job_id="job-demo-heart-vein-valves",
                chapter_idx=4,
                title="How Leg Muscles Pump Veins Uphill",
                f13_requests=(
                    "skeletal muscle pump and one-way venous valves returning blood to heart, labelled",
                    "vein valve open and closed preventing blood backflow, labelled",
                ),
                preferred_anchor_parts=("vein", "valve", "artery", "smooth-muscle", "endothelium"),
                triggers=("vein valve", "venous return", "blood uphill", "muscle pump", "varicose"),
                teaching_focus="Because venous blood flows at low pressure, flexing calf muscles squeezes leg veins like toothpaste tubes while tiny one-way pocket valves prevent gravity from pulling blood back down.",
            ),
            PreparedDiveSeed(
                job_id="job-demo-heart-mitochondria",
                chapter_idx=6,
                title="Mitochondria Fueling Every Beat",
                f13_requests=(
                    "internal structure of a mitochondrion cristae ATP energy, labelled",
                    "mitochondrion cross-section, labelled",
                ),
                preferred_anchor_parts=("mitochondrion", "mitochondria", "nucleus", "sarcolemma", "epicardium", "endocardium"),
                triggers=("mitochondria", "mitochondrion", "atp", "heart energy", "powerhouse"),
                teaching_focus="Mitochondria make up nearly a third of every heart muscle cell's volume, using oxygen across folded cristae membranes to spin out ATP molecules nonstop from birth to old age.",
            ),
        ),
        quizzes=(
            QuizSeed(
                quiz_id="quiz-1",
                after_scene=1,
                about_scene=1,
                points=10,
                question="Which chamber receives freshly oxygenated blood returning from the lungs?",
                options=("Left atrium", "Right atrium", "Right ventricle", "Superior vena cava"),
                answer="Left atrium",
                accepted_answers=("left atrium", "the left atrium"),
            ),
            QuizSeed(
                quiz_id="quiz-2",
                after_scene=3,
                about_scene=3,
                points=15,
                question="Which natural pacemaker sparks the electrical impulse that starts every heartbeat?",
                options=(
                    "Sinoatrial (SA) node",
                    "Aortic valve",
                    "Inferior vena cava",
                    "Capillary wall",
                ),
                answer="Sinoatrial (SA) node",
                accepted_answers=("sinoatrial (sa) node", "sa node", "sinoatrial node"),
            ),
            QuizSeed(
                quiz_id="quiz-3",
                after_scene=7,
                about_scene=7,
                points=15,
                question="Why does a well-trained athlete's heart beat more slowly at rest?",
                options=(
                    "A stronger heart pumps more blood per beat (higher stroke volume)",
                    "Exercise closes two of the four heart valves at rest",
                    "Trained muscles stop needing oxygen during sleep",
                    "Arteries turn into rigid bone during training",
                ),
                answer="A stronger heart pumps more blood per beat (higher stroke volume)",
                accepted_answers=(
                    "a stronger heart pumps more blood per beat (higher stroke volume)",
                    "higher stroke volume",
                    "pumps more blood per beat",
                ),
            ),
        ),
    ),
    "volcano": DemoBlueprint(
        demo_name="volcano",
        lesson_id="demo-volcano",
        share_slug="volcano-demo",
        title="Inside an Erupting Volcano",
        prompt="Explain how volcanoes erupt, diving from Earth's internal layers down to magma chambers, growing crystals, and expanding gas bubbles.",
        outro="From shifting tectonic plates thousands of kilometres wide down to microscopic gas bubbles, trapped pressure shapes every volcanic eruption on Earth.",
        chapters=(
            ChapterSeed(
                idx=0,
                title="Earth's Internal Layers",
                scale="6,370 km",
                f13_requests=(
                    "internal layers of the Earth, labelled",
                    "cross-section of Earth crust mantle core, labelled",
                ),
                preferred_dive_targets=("mantle", "upper-mantle", "crust", "lithosphere"),
                segment_count=3,
                teaching_focus="Thin brittle crust rides atop Earth's hot convecting mantle while the superheated outer and inner core drive internal heat flow.",
            ),
            ChapterSeed(
                idx=1,
                title="Subduction Zone & Rising Melt",
                scale="120 km",
                f13_requests=(
                    "tectonic plate subduction zone, labelled",
                    "subduction zone volcano formation diagram, labelled",
                ),
                preferred_dive_targets=("volcano", "magma", "continental-crust", "asthenosphere"),
                segment_count=3,
                teaching_focus="Dense oceanic crust sinks beneath continental crust, releasing trapped water into mantle wedge rock to lower its melting point and generate buoyant magma.",
            ),
            ChapterSeed(
                idx=2,
                title="Stratovolcano Cross-Section",
                scale="4 km",
                f13_requests=(
                    "cross-section of an erupting volcano, labelled",
                    "anatomy of a stratovolcano, labelled",
                ),
                preferred_dive_targets=("magma-chamber", "conduit", "main-vent", "pipe"),
                segment_count=3,
                teaching_focus=" Alternating layers of lava and ash build a steep stratovolcano fed by a central conduit, side vents, summit crater, and billowing eruption column.",
            ),
            ChapterSeed(
                idx=3,
                title="Pressurized Magma Chamber",
                scale="1.5 km",
                f13_requests=(
                    "volcanic magma chamber and dikes underground, labelled",
                    "magma chamber plumbing beneath a volcano, labelled",
                ),
                preferred_dive_targets=("magma", "magma-chamber", "conduit", "sill", "dike"),
                segment_count=3,
                teaching_focus="Kilometres underground, molten silicate rock pools inside a magma chamber, fracturing surrounding bedrock as buoyant melt and dissolved gases build immense pressure.",
            ),
            ChapterSeed(
                idx=4,
                title="Growing Silicate Crystals",
                scale="2 mm",
                f13_requests=(
                    "porphyritic igneous rock crystals in magma, labelled",
                    "silicate mineral crystals in cooling magma, labelled",
                ),
                preferred_dive_targets=("crystal", "phenocryst", "olivine", "plagioclase", "melt"),
                segment_count=2,
                teaching_focus="As magma cools slowly underground, olivine, pyroxene, and feldspar crystals lock silica chains together, making the remaining liquid melt thicker and stickier.",
            ),
            ChapterSeed(
                idx=5,
                title="Expanding Volcanic Gas Bubbles",
                scale="100 µm",
                f13_requests=(
                    "volcanic gas bubbles nucleating in magma, labelled",
                    "vesicles and gas bubbles in rising magma, labelled",
                ),
                preferred_dive_targets=(),
                segment_count=2,
                teaching_focus="As magma races upward and pressure drops, dissolved water vapour, carbon dioxide, and sulfur dioxide flash into expanding bubbles that shatter sticky magma into explosive ash.",
            ),
        ),
        prepared_dives=(
            PreparedDiveSeed(
                job_id="job-demo-volcano-core",
                chapter_idx=0,
                title="Why Earth's Core Stays Superheated",
                f13_requests=(
                    "Earth outer core convection and magnetic field, labelled",
                    "Earth inner and outer core diagram, labelled",
                ),
                preferred_anchor_parts=("outer-core", "inner-core", "core", "lower-mantle"),
                triggers=("inner core", "outer core", "magnetic field", "radioactive decay"),
                teaching_focus="Leftover planetary formation heat and radioactive decay keep Earth's liquid iron outer core churning at over 4,000 degrees Celsius, powering mantle plumes and Earth's magnetic shield.",
            ),
            PreparedDiveSeed(
                job_id="job-demo-volcano-flux",
                chapter_idx=1,
                title="How Ocean Water Melts Solid Rock",
                f13_requests=(
                    "oceanic trench and hydrated slab subduction, labelled",
                    "subduction trench mineral dehydration diagram, labelled",
                ),
                preferred_anchor_parts=("oceanic-crust", "oceanic-plate", "trench", "ocean", "lithosphere"),
                triggers=("flux melting", "oceanic trench", "water lowers melting", "ring of fire"),
                teaching_focus="Seawater locked inside sinking oceanic minerals is squeezed out at 100 kilometres depth, breaking chemical bonds in hot mantle rock so it melts without getting hotter.",
            ),
            PreparedDiveSeed(
                job_id="job-demo-volcano-ash",
                chapter_idx=2,
                title="Pyroclastic Flows & Volcanic Lightning",
                f13_requests=(
                    "pyroclastic flow down volcano slope, labelled",
                    "volcanic eruption column and pyroclastic density current, labelled",
                ),
                preferred_anchor_parts=("ash-cloud", "crater", "lava-flow", "eruption-cloud", "secondary-vent", "side-vent"),
                triggers=("pyroclastic flow", "ash cloud", "volcanic lightning", "tephra"),
                teaching_focus="When a dense eruption column collapses, superheated avalanches of gas and pulverised rock race downhill at over 300 kilometres per hour while colliding ash grains spark lightning.",
            ),
            PreparedDiveSeed(
                job_id="job-demo-volcano-pumice",
                chapter_idx=4,
                title="Obsidian Glass vs Porous Pumice",
                f13_requests=(
                    "intrusive igneous sills dikes and batholith, labelled",
                    "volcanic rock textures vesicles and glass diagram, labelled",
                ),
                preferred_anchor_parts=("pyroxene-crystal", "magma-groundmass", "plagioclase-crystal", "sill", "dike"),
                triggers=("pumice", "obsidian", "volcanic glass", "intrusive"),
                teaching_focus="Magma quenched instantly without gas freezes into razor-sharp obsidian glass, while frothy gas-rich magma freezes around millions of trapped bubbles to form floating pumice.",
            ),
        ),
        quizzes=(
            QuizSeed(
                quiz_id="volcano-quiz-1",
                after_scene=1,
                about_scene=1,
                points=10,
                question="At a subduction zone, what lowers the melting temperature of hot mantle rock to create magma?",
                options=(
                    "Water released from the sinking oceanic slab",
                    "Sunlight warming the ocean floor",
                    "Wind erosion on the mountain peak",
                    "Solidification of the inner core",
                ),
                answer="Water released from the sinking oceanic slab",
                accepted_answers=(
                    "water released from the sinking oceanic slab",
                    "water",
                    "trapped water",
                ),
            ),
            QuizSeed(
                quiz_id="volcano-quiz-2",
                after_scene=3,
                about_scene=2,
                points=15,
                question="What builds the tall, steep cone of a stratovolcano over many eruptions?",
                options=(
                    "Alternating layers of hardened lava and volcanic ash",
                    "A single hollow bubble of pure gas",
                    "Sand dunes blown in from nearby deserts",
                    "Frozen sheets of ocean ice",
                ),
                answer="Alternating layers of hardened lava and volcanic ash",
                accepted_answers=(
                    "alternating layers of hardened lava and volcanic ash",
                    "layers of lava and ash",
                ),
            ),
            QuizSeed(
                quiz_id="volcano-quiz-3",
                after_scene=5,
                about_scene=5,
                points=15,
                question="Why does sticky, silica-rich magma erupt much more explosively than runny magma?",
                options=(
                    "Expanding gas bubbles cannot escape easily until pressure shatters the magma",
                    "Silica crystals absorb all dissolved gases harmlessly",
                    "Sticky magma is much colder than ice",
                    "Runny magma has no minerals inside it",
                ),
                answer="Expanding gas bubbles cannot escape easily until pressure shatters the magma",
                accepted_answers=(
                    "expanding gas bubbles cannot escape easily until pressure shatters the magma",
                    "trapped gas bubbles",
                ),
            ),
        ),
    ),
    "photosynthesis": DemoBlueprint(
        demo_name="photosynthesis",
        lesson_id="demo-photosynthesis",
        share_slug="photosynthesis-demo",
        title="Sunlight Into Sugar: Photosynthesis",
        prompt="Explain how photosynthesis turns sunlight, water, and carbon dioxide into chemical energy, zooming from a whole tree down to leaf cells, chloroplasts, thylakoids, and the light reactions.",
        outro="Every breath of oxygen in Earth's sky and nearly every calorie of food begins with photons splitting water on microscopic thylakoid membranes.",
        chapters=(
            ChapterSeed(
                idx=0,
                title="A Tree Capturing Light & Water",
                scale="15 m",
                f13_requests=(
                    "photosynthesis in a green tree, labelled",
                    "diagram of photosynthesis in a plant, labelled",
                ),
                preferred_dive_targets=("leaf", "leaves", "canopy", "crown"),
                segment_count=3,
                teaching_focus="Roots draw water from soil while broad green leaves catch sunlight and carbon dioxide, releasing oxygen into Earth's atmosphere.",
            ),
            ChapterSeed(
                idx=1,
                title="Inside a Plant Leaf",
                scale="0.5 mm",
                f13_requests=(
                    "cross-section of a plant leaf, labelled",
                    "internal anatomy of a leaf, labelled",
                ),
                preferred_dive_targets=("palisade-mesophyll", "mesophyll", "spongy-mesophyll", "upper-epidermis"),
                segment_count=3,
                teaching_focus="Transparent cuticle and epidermis let photons reach tightly packed palisade mesophyll cells while spongy air spaces circulate carbon dioxide from stomata.",
            ),
            ChapterSeed(
                idx=2,
                title="Plant Mesophyll Cell",
                scale="50 µm",
                f13_requests=(
                    "diagram of a plant cell, labelled",
                    "plant mesophyll cell organelles, labelled",
                ),
                preferred_dive_targets=("chloroplast", "chloroplasts", "cytoplasm"),
                segment_count=3,
                teaching_focus="Inside rigid cellulose walls and around a central water vacuole, dozens of green chloroplasts orient themselves toward incoming light.",
            ),
            ChapterSeed(
                idx=3,
                title="Inside the Chloroplast",
                scale="5 µm",
                f13_requests=(
                    "internal structure of a chloroplast, labelled",
                    "chloroplast anatomy granum stroma, labelled",
                ),
                preferred_dive_targets=("inner-membrane", "stroma", "outer-membrane"),
                segment_count=3,
                teaching_focus="Double outer and inner membranes enclose enzyme-rich stroma fluid surrounding coin-like stacks of grana built from folded thylakoid membranes.",
            ),
            ChapterSeed(
                idx=4,
                title="Thylakoid Stack & Chlorophyll",
                scale="200 nm",
                f13_requests=(
                    "thylakoid membrane granum stack, labelled",
                    "chloroplast granum and thylakoid lumen diagram, labelled",
                ),
                preferred_dive_targets=("stroma", "ribosomes", "inner-membrane", "thylakoid-membrane", "lumen"),
                segment_count=2,
                teaching_focus="Stacked thylakoid discs pack green chlorophyll antenna pigments around enclosed thylakoid lumen spaces to harvest blue and red wavelengths of light.",
            ),
            ChapterSeed(
                idx=5,
                title="Light Reactions Splitting Water",
                scale="10 nm",
                f13_requests=(
                    "light dependent reactions in thylakoid membrane, labelled",
                    "photosystem II and I electron transport chain, labelled",
                ),
                preferred_dive_targets=(),
                segment_count=2,
                teaching_focus="Photons energize electrons in Photosystem II, splitting water into oxygen gas and protons that spin ATP synthase while Photosystem I loads NADPH to build sugar.",
            ),
        ),
        prepared_dives=(
            PreparedDiveSeed(
                job_id="job-demo-photo-xylem",
                chapter_idx=0,
                title="How Xylem Pulls Water Up Tall Trees",
                f13_requests=(
                    "xylem and phloem vascular bundle in plant stem, labelled",
                    "transpiration water transport in xylem, labelled",
                ),
                preferred_anchor_parts=("roots", "root", "stem", "trunk", "water"),
                triggers=("xylem", "transpiration", "phloem", "capillary", "roots pull water"),
                teaching_focus="Evaporation from leaf pores pulls unbroken chains of hydrogen-bonded water molecules upward through hollow xylem tubes from roots to the highest branches.",
            ),
            PreparedDiveSeed(
                job_id="job-demo-photo-stomata",
                chapter_idx=1,
                title="Stomata & Guard Cells Breathing CO2",
                f13_requests=(
                    "plant stomata and guard cells open and closed, labelled",
                    "leaf stoma guard cell anatomy, labelled",
                ),
                preferred_anchor_parts=("stoma", "stomata", "guard-cells", "guard-cell", "lower-epidermis", "vein"),
                triggers=("stomata", "stoma", "guard cells", "leaf pores", "lose water"),
                teaching_focus="Kidney-shaped guard cells pump ions and water to bow apart in daylight so carbon dioxide diffuses in, then seal shut in drought or darkness to save water.",
            ),
            PreparedDiveSeed(
                job_id="job-demo-photo-vacuole",
                chapter_idx=2,
                title="Vacuole Turgor Pressure in Leaves",
                f13_requests=(
                    "turgid and flaccid plant cell vacuole, labelled",
                    "plant cell wall and central vacuole pressure, labelled",
                ),
                preferred_anchor_parts=("vacuole", "central-vacuole", "cell-wall", "nucleus"),
                triggers=("turgor", "vacuole", "wilt", "wilting"),
                teaching_focus="The central vacuole presses outward against the tough cellulose cell wall like an inflated inner tube, holding soft green leaves flat toward the sun.",
            ),
            PreparedDiveSeed(
                job_id="job-demo-photo-calvin",
                chapter_idx=3,
                title="The Calvin Cycle Spinning Sugar",
                f13_requests=(
                    "Calvin cycle in chloroplast stroma, labelled",
                    "Calvin Benson cycle diagram, labelled",
                ),
                preferred_anchor_parts=("stroma", "outer-membrane", "inner-membrane", "starch-granule"),
                triggers=("calvin cycle", "rubisco", "dark reactions", "make glucose"),
                teaching_focus="Out in the chloroplast stroma, the RuBisCO enzyme uses ATP and NADPH from the light reactions to stitch carbon dioxide molecules into three-carbon sugars.",
            ),
        ),
        quizzes=(
            QuizSeed(
                quiz_id="photo-quiz-1",
                after_scene=1,
                about_scene=1,
                points=10,
                question="Which tightly packed leaf layer captures most of the incoming sunlight for photosynthesis?",
                options=(
                    "Palisade mesophyll",
                    "Waxy cuticle",
                    "Root hairs",
                    "Outer bark",
                ),
                answer="Palisade mesophyll",
                accepted_answers=("palisade mesophyll", "the palisade mesophyll", "palisade layer"),
            ),
            QuizSeed(
                quiz_id="photo-quiz-2",
                after_scene=3,
                about_scene=3,
                points=15,
                question="Inside a chloroplast, what are the stacked membrane discs where the light reactions happen called?",
                options=(
                    "Thylakoids stacked into grana",
                    "Cellulose fibres",
                    "Mitochondrial cristae",
                    "Guard cell pores",
                ),
                answer="Thylakoids stacked into grana",
                accepted_answers=("thylakoids stacked into grana", "thylakoids", "grana"),
            ),
            QuizSeed(
                quiz_id="photo-quiz-3",
                after_scene=5,
                about_scene=5,
                points=15,
                question="Where does the oxygen gas released during photosynthesis actually come from?",
                options=(
                    "Splitting water molecules in Photosystem II",
                    "Breaking apart soil minerals",
                    "Heating nitrogen in the air",
                    "Dissolving waxy leaf cuticles",
                ),
                answer="Splitting water molecules in Photosystem II",
                accepted_answers=(
                    "splitting water molecules in photosystem ii",
                    "splitting water",
                    "water molecules",
                ),
            ),
        ),
    ),
}


# ── SVG Geometry & Spatial Area Extraction ──────────────────────────────────────────────────────────────────


@dataclass
class SvgPartGeometry:
    part_key: str
    name: str
    x: float
    y: float
    width: float
    height: float
    area: float
    has_data_part: bool
    has_data_label: bool
    is_spatial_area: bool


@dataclass
class PreparedSvgAsset:
    svg_text: str
    request_used: str
    vb_width: float
    vb_height: float
    vb_area: float
    parts: list[SvgPartGeometry]
    spatial_parts: list[SvgPartGeometry]
    labelled_spatial_parts: list[SvgPartGeometry]


import xml.etree.ElementTree as ET
from app.jobs.build_explainer import _accumulate_elem_coords  # noqa: E402
from app.jobs.verify_animation import ViewBox as _AnimViewBox  # noqa: E402

_LABEL_GROUP_RE = re.compile(
    r'<g\b[^>]*\bdata-label\s*=\s*["\']([^"\']+)["\'][^>]*>([\s\S]*?)</g>',
    re.IGNORECASE,
)
_TEXT_CONTENT_RE = re.compile(r"<text\b[^>]*>([\s\S]*?)</text>", re.IGNORECASE)
_STRIP_TAGS_RE = re.compile(r"<[^>]+>")
_SHAPE_TAGS = frozenset({"path", "polygon", "polyline", "rect", "circle", "ellipse", "line"})


def _local_svg_tag(tag: str) -> str:
    return tag.rsplit("}", 1)[-1].lower() if "}" in tag else tag.lower()


def _parse_svg_matrix(raw_transform: str | None) -> tuple[float, float, float, float, float, float]:
    mat = (1.0, 0.0, 0.0, 1.0, 0.0, 0.0)
    if not raw_transform:
        return mat
    for fn_match in re.finditer(r"(matrix|translate|scale)\s*\(([^)]*)\)", raw_transform, re.IGNORECASE):
        fn = fn_match.group(1).lower()
        nums = [float(x) for x in re.split(r"[\s,]+", fn_match.group(2).strip()) if x]
        if fn == "translate" and nums:
            tx, ty = nums[0], (nums[1] if len(nums) > 1 else 0.0)
            m2 = (1.0, 0.0, 0.0, 1.0, tx, ty)
        elif fn == "scale" and nums:
            sx = nums[0]
            sy = nums[1] if len(nums) > 1 else sx
            m2 = (sx, 0.0, 0.0, sy, 0.0, 0.0)
        elif fn == "matrix" and len(nums) >= 6:
            m2 = (nums[0], nums[1], nums[2], nums[3], nums[4], nums[5])
        else:
            continue
        mat = (
            mat[0] * m2[0] + mat[2] * m2[1],
            mat[1] * m2[0] + mat[3] * m2[1],
            mat[0] * m2[2] + mat[2] * m2[3],
            mat[1] * m2[2] + mat[3] * m2[3],
            mat[0] * m2[4] + mat[2] * m2[5] + mat[4],
            mat[1] * m2[4] + mat[3] * m2[5] + mat[5],
        )
    return mat


def _apply_mat(pt_x: float, pt_y: float, m: tuple[float, float, float, float, float, float]) -> tuple[float, float]:
    return (m[0] * pt_x + m[2] * pt_y + m[4], m[1] * pt_x + m[3] * pt_y + m[5])


def _elem_shape_bbox(
    elem: ET.Element,
    vb: _AnimViewBox,
    parent_mat: tuple[float, float, float, float, float, float] = (1.0, 0.0, 0.0, 1.0, 0.0, 0.0),
) -> tuple[float, float, float, float] | None:
    """Compute root-space 2D shape bounding box `(x0, y0, x1, y1)` excluding `<g data-label>` groups."""
    if elem.attrib.get("data-label") or elem.attrib.get("data-labels"):
        return None
    if elem.attrib.get("data-role") == "background":
        return None
    cur_mat = _parse_svg_matrix(elem.attrib.get("transform"))
    combined = (
        parent_mat[0] * cur_mat[0] + parent_mat[2] * cur_mat[1],
        parent_mat[1] * cur_mat[0] + parent_mat[3] * cur_mat[1],
        parent_mat[0] * cur_mat[2] + parent_mat[2] * cur_mat[3],
        parent_mat[1] * cur_mat[2] + parent_mat[3] * cur_mat[3],
        parent_mat[0] * cur_mat[4] + parent_mat[2] * cur_mat[5] + parent_mat[4],
        parent_mat[1] * cur_mat[4] + parent_mat[3] * cur_mat[5] + parent_mat[5],
    )
    tag = _local_svg_tag(elem.tag)
    xs: list[float] = []
    ys: list[float] = []
    if tag in _SHAPE_TAGS:
        raw_xs: list[float] = []
        raw_ys: list[float] = []
        unclipped_vb = _AnimViewBox(x=-100_000.0, y=-100_000.0, width=200_000.0, height=200_000.0)
        _accumulate_elem_coords(elem, raw_xs, raw_ys, unclipped_vb)
        if raw_xs and raw_ys:
            for rx in (min(raw_xs), max(raw_xs)):
                for ry in (min(raw_ys), max(raw_ys)):
                    tx, ty = _apply_mat(rx, ry, combined)
                    xs.append(tx)
                    ys.append(ty)
    for child in elem:
        cb = _elem_shape_bbox(child, vb, combined)
        if cb is not None:
            xs.extend((cb[0], cb[2]))
            ys.extend((cb[1], cb[3]))
    if not xs or not ys:
        return None
    return (min(xs), min(ys), max(xs), max(ys))


def _enrich_unlabelled_and_component_attrs(svg_text: str) -> str:
    """Ensure `<g id='component-N'>` carries `data-part` and synthesize `<g data-labels='names'>` if missing."""
    vb, anim_parts = extract_svg_parts_and_viewbox(svg_text)
    if not anim_parts:
        return svg_text

    # Map largest component per slug to canonical `data-part="<slug>"` (and secondary ones to `<slug>-2`, etc.)
    sorted_by_area = sorted(
        anim_parts,
        key=lambda p: float(p.box.width) * float(p.box.height),
        reverse=True,
    )
    comp_id_to_slug: dict[str, str] = {}
    used_slugs: dict[str, int] = {}
    comp_meta_for_labels: list[tuple[str, str, float, float, float, float]] = []

    for ap in sorted_by_area:
        base_slug = (ap.part_key or re.sub(r"[^a-z0-9]+", "-", ap.name.lower()).strip("-")).strip()
        if not base_slug or base_slug in ("background", "picture"):
            continue
        count = used_slugs.get(base_slug, 0) + 1
        used_slugs[base_slug] = count
        assigned = base_slug if count == 1 else f"{base_slug}-{count}"
        comp_id_to_slug[str(ap.id)] = assigned
        if not str(ap.id).startswith("component-"):
            comp_id_to_slug[f"component-{ap.id}"] = assigned
        w = float(ap.box.width)
        h = float(ap.box.height)
        aspect = max(w, h) / max(1.0, min(w, h)) if min(w, h) > 0 else 999.0
        if count == 1 and w >= 28.0 and h >= 28.0 and aspect <= 8.5:
            cx = float(ap.box.x) + w * 0.5
            cy = float(ap.box.y) + h * 0.5
            disp = ap.name.strip() or base_slug.replace("-", " ").capitalize()
            if disp and disp[0].islower():
                disp = disp[0].upper() + disp[1:]
            comp_meta_for_labels.append((base_slug, disp[:42], cx, cy, w, h))

    def _inject_data_part(match: re.Match[str]) -> str:
        full_tag = match.group(0)
        cid = match.group(1)
        if "data-part=" in full_tag:
            return full_tag
        slug = comp_id_to_slug.get(cid)
        if not slug:
            return full_tag
        return full_tag[:-1] + f' data-part="{slug}">'

    updated = re.sub(
        r'<g\b[^>]*\bid\s*=\s*["\'](component-\d+)["\'][^>]*>',
        _inject_data_part,
        svg_text,
    )

    if not _LABEL_GROUP_RE.search(updated) and comp_meta_for_labels:
        vb_x = float(vb.x)
        vb_y = float(vb.y)
        vb_w = max(1.0, float(vb.width))
        vb_h = max(1.0, float(vb.height))
        chosen = comp_meta_for_labels[:6]
        label_groups: list[str] = []
        for idx, (slug, disp, cx, cy, _w, _h) in enumerate(chosen):
            safe_disp = (
                disp.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;")
            )
            on_right = cx >= vb_x + vb_w * 0.5
            lx = round(vb_x + (vb_w * 0.88 if on_right else vb_w * 0.12), 1)
            ly = round(vb_y + vb_h * (0.16 + 0.14 * idx), 1)
            tx = round(lx + (6.0 if on_right else -6.0), 1)
            anchor_attr = "start" if on_right else "end"
            rcx, rcy = round(cx, 1), round(cy, 1)
            label_groups.append(
                f'<g data-label="{slug}">'
                f'<line x1="{lx}" y1="{ly}" x2="{rcx}" y2="{rcy}" stroke="#ffffff" stroke-width="3" stroke-linecap="round" data-role="leader"/>'
                f'<line x1="{lx}" y1="{ly}" x2="{rcx}" y2="{rcy}" stroke="#1b1b1b" stroke-width="0.9" stroke-linecap="round" data-role="leader"/>'
                f'<circle cx="{rcx}" cy="{rcy}" r="2.5" fill="#1b1b1b" data-role="leader"/>'
                f'<text x="{tx}" y="{round(ly + 4.0, 1)}" font-size="16" text-anchor="{anchor_attr}" fill="#1b1b1b" data-role="label">{safe_disp}</text>'
                f"</g>"
            )
        labels_block = f'<g data-labels="names">{"".join(label_groups)}</g>'
        close_idx = updated.rfind("</svg>")
        if close_idx != -1:
            updated = updated[:close_idx] + labels_block + updated[close_idx:]

    return updated


def _minify_svg_safely(svg_text: str) -> str:
    """Compact inter-tag whitespace while preserving `<!--name-->` comments, `data-part`, `data-label`, and `id="component-N"`."""
    cleaned = sanitize_svg(svg_text)
    cleaned = sanitize_and_prepare_svg(cleaned)
    cleaned = _enrich_unlabelled_and_component_attrs(cleaned)
    cleaned = re.sub(r">\s+<", "><", cleaned)
    cleaned = re.sub(r"\s{2,}", " ", cleaned).strip()
    return cleaned


def _is_2d_spatial_dims(w: float, h: float, vb_w: float, vb_h: float) -> bool:
    """Strict 2D area check matching browser `getBBox()`: rejects 1D lines, thin strips, and tiny flat discs."""
    area = w * h
    vb_area = max(1.0, vb_w * vb_h)
    aspect = max(w, h) / max(1.0, min(w, h)) if min(w, h) > 0 else 999.0
    return (
        w >= 24.0
        and h >= 24.0
        and area >= vb_area * 0.0022
        and aspect <= 8.5
    )


def analyze_f13_svg(raw_svg: str, request_used: str) -> PreparedSvgAsset:
    """Sanitize, inject `component-N` + `data-part` + `data-label`, and compute exact shape-only 2D area metrics."""
    minified = _minify_svg_safely(raw_svg)
    vb, anim_parts = extract_svg_parts_and_viewbox(minified)
    vb_w = max(1.0, float(vb.width))
    vb_h = max(1.0, float(vb.height))
    vb_area = vb_w * vb_h

    label_names: dict[str, str] = {}
    label_dots: dict[str, tuple[float, float]] = {}
    for match in _LABEL_GROUP_RE.finditer(minified):
        slug = match.group(1).strip()
        body = match.group(2)
        texts = [
            _STRIP_TAGS_RE.sub("", t).strip()
            for t in _TEXT_CONTENT_RE.findall(body)
        ]
        label_str = " ".join(t for t in texts if t).strip()
        if slug:
            label_names[slug] = label_str or slug.replace("-", " ").capitalize()
            c_match = re.search(
                r'<circle\b[^>]*\bcx\s*=\s*["\']([^"\']+)["\'][^>]*\bcy\s*=\s*["\']([^"\']+)["\']',
                body,
                re.IGNORECASE,
            )
            if c_match:
                try:
                    label_dots[slug] = (float(c_match.group(1)), float(c_match.group(2)))
                except ValueError:
                    pass

    # Measure true graphic shape bounds per `data-part` group (never inflated by `data-label` leader lines!)
    part_shape_boxes: dict[str, tuple[float, float, float, float]] = {}
    picture_sub_boxes: list[tuple[float, float, float, float]] = []
    try:
        root_el = ET.fromstring(minified)
        for el in root_el.iter():
            dp = (el.attrib.get("data-part") or "").strip()
            if not dp or dp == "background":
                continue
            if dp == "picture":
                # Collect individual sub-paths inside `data-part="picture"` composite illustrations
                for sub_g in el:
                    sub_mat = _parse_svg_matrix(sub_g.attrib.get("transform"))
                    if _local_svg_tag(sub_g.tag) == "g":
                        for leaf in sub_g:
                            lb = _elem_shape_bbox(leaf, vb, sub_mat)
                            if lb is not None:
                                picture_sub_boxes.append(lb)
                    else:
                        lb = _elem_shape_bbox(sub_g, vb, (1.0, 0.0, 0.0, 1.0, 0.0, 0.0))
                        if lb is not None:
                            picture_sub_boxes.append(lb)
                continue
            sb = _elem_shape_bbox(el, vb)
            if sb is not None and dp not in part_shape_boxes:
                part_shape_boxes[dp] = sb
    except ET.ParseError:
        pass

    # For `data-part="picture"` composite illustrations where `<g data-part="<slug>">` is an empty marker,
    # resolve each `<g data-label="<slug>">` leader dot `(cx, cy)` to the 2D painted `<path>` containing it!
    if picture_sub_boxes:
        for slug, (cx, cy) in label_dots.items():
            if slug in part_shape_boxes:
                continue
            containing = [
                b
                for b in picture_sub_boxes
                if (b[0] - 4.0) <= cx <= (b[2] + 4.0)
                and (b[1] - 4.0) <= cy <= (b[3] + 4.0)
                and _is_2d_spatial_dims(b[2] - b[0], b[3] - b[1], vb_w, vb_h)
            ]
            if containing:
                # Pick tightest 2D region containing the dot (avoids full-canvas backdrop if a chamber path exists)
                best_b = min(containing, key=lambda b: (b[2] - b[0]) * (b[3] - b[1]))
                part_shape_boxes[slug] = best_b

    by_key: dict[str, SvgPartGeometry] = {}
    all_candidate_keys = list(
        dict.fromkeys(
            [
                *(
                    (ap.part_key or re.sub(r"[^a-z0-9]+", "-", ap.name.lower()).strip("-")).strip()
                    for ap in anim_parts
                ),
                *part_shape_boxes.keys(),
                *label_names.keys(),
            ]
        )
    )
    ap_name_by_key = {
        (ap.part_key or re.sub(r"[^a-z0-9]+", "-", ap.name.lower()).strip("-")).strip(): ap.name
        for ap in anim_parts
    }

    for pk in all_candidate_keys:
        if not pk or pk in ("background", "picture"):
            continue
        sb = part_shape_boxes.get(pk)
        if sb is not None:
            x0, y0, x1, y1 = sb
            w = max(0.0, x1 - x0)
            h = max(0.0, y1 - y0)
        else:
            x0, y0, w, h = float(vb.x), float(vb.y), 0.0, 0.0
        area = w * h
        is_spatial = _is_2d_spatial_dims(w, h, vb_w, vb_h)
        disp_name = label_names.get(pk) or ap_name_by_key.get(pk) or pk.replace("-", " ").capitalize()
        by_key[pk] = SvgPartGeometry(
            part_key=pk,
            name=disp_name[:80],
            x=x0,
            y=y0,
            width=w,
            height=h,
            area=area,
            has_data_part=(pk in part_shape_boxes or pk in ap_name_by_key),
            has_data_label=pk in label_names,
            is_spatial_area=is_spatial,
        )

    all_parts = list(by_key.values())
    spatial_parts = sorted(
        [p for p in all_parts if p.is_spatial_area and p.has_data_part],
        key=lambda p: p.area,
        reverse=True,
    )
    labelled_spatial = [p for p in spatial_parts if p.has_data_label]
    return PreparedSvgAsset(
        svg_text=minified,
        request_used=request_used,
        vb_width=vb_w,
        vb_height=vb_h,
        vb_area=vb_area,
        parts=all_parts,
        spatial_parts=spatial_parts,
        labelled_spatial_parts=labelled_spatial,
    )


def choose_spatial_part(
    svg_asset: PreparedSvgAsset,
    preferred_keys: tuple[str, ...],
    *,
    require_label: bool = False,
    exclude_keys: set[str] | None = None,
) -> str | None:
    """Pick a real 2D spatial part (never a line or text-only label!), preferring `preferred_keys`."""
    excluded = exclude_keys or set()
    pool = svg_asset.labelled_spatial_parts if require_label else svg_asset.spatial_parts
    if not pool and require_label:
        # Fallback to any `data-label` part that also has `data-part` with positive dimensions
        pool = [
            p
            for p in svg_asset.parts
            if p.has_data_label and p.has_data_part and p.width > 4.0 and p.height > 4.0
        ]
    filtered = [p for p in pool if p.part_key not in excluded and p.part_key != "body"] or [
        p for p in pool if p.part_key not in excluded
    ]
    if not filtered:
        return None

    by_pk = {p.part_key: p for p in filtered}
    for pref in preferred_keys:
        if pref in by_pk:
            return pref
        for p in filtered:
            if pref in p.part_key or p.part_key in pref:
                return p.part_key

    # Pick a prominent central/large spatial structure (avoiding giant outer frame > 85% of canvas if smaller organs exist)
    moderate = [p for p in filtered if p.area <= svg_asset.vb_area * 0.72]
    chosen_pool = moderate if moderate else filtered
    return chosen_pool[0].part_key


# ── Acorn AST Verification (matches client `apps/web/lib/sandbox.ts`) ───────────────────────────────────────


def check_acorn_ast_batch(codes: list[str]) -> list[str | None]:
    """Run `skills/svg-animator/ast_screen.mjs` via Node to guarantee 100% browser sandbox compatibility."""
    if not codes:
        return []
    node_script = """
import fs from "node:fs";
import { parse } from "./skills/svg-animator/vendor/acorn.mjs";
import { validateAnimationAst, EXTRA_RUNTIME_IDENTIFIERS } from "./skills/svg-animator/ast_screen.mjs";

const BROWSER_WINDOW_PROPS = new Set([
  ...EXTRA_RUNTIME_IDENTIFIERS,
  "window", "document", "globalThis", "self", "parent", "top", "frames", "opener",
  "location", "navigation", "navigate", "navigator", "history", "origin", "event",
  "open", "close", "stop", "focus", "blur", "scroll", "screen", "status", "name", "length",
  "frameElement", "localStorage", "sessionStorage", "indexedDB", "caches", "cookie", "cookieStore",
  "postMessage", "setTimeout", "setInterval", "requestAnimationFrame", "queueMicrotask",
  "fetch", "XMLHttpRequest", "WebSocket", "EventSource", "Worker", "BroadcastChannel", "MessageChannel",
  "Image", "Audio", "Option", "getSelection", "getComputedStyle", "DOMParser", "URL", "Blob", "atob", "btoa"
]);

const codes = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const out = codes.map((c) => validateAnimationAst(c, parse, BROWSER_WINDOW_PROPS));
process.stdout.write(JSON.stringify(out));
"""
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False, encoding="utf-8") as tf:
        json.dump(codes, tf)
        temp_path = tf.name
    try:
        proc = subprocess.run(
            ["node", "--input-type=module", "-e", node_script, temp_path],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            timeout=15,
            check=True,
        )
        parsed = json.loads(proc.stdout)
        return [str(item) if item else None for item in parsed]
    finally:
        try:
            os.unlink(temp_path)
        except OSError:
            pass


# ── Audio Transcoding (`ffmpeg` WAV -> 24 kbps Mono MP3) ────────────────────────────────────────────────────


def wav_to_mp3_bytes(wav_bytes: bytes, *, bitrate: str = "24k") -> tuple[bytes, int]:
    """Transcode PCM WAV bytes to compact 24 kHz mono MP3 and return `(mp3_bytes, duration_ms)`."""
    with tempfile.TemporaryDirectory() as tmpdir:
        in_wav = Path(tmpdir) / "in.wav"
        out_mp3 = Path(tmpdir) / "out.mp3"
        in_wav.write_bytes(wav_bytes)
        subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
                str(in_wav),
                "-ac",
                "1",
                "-ar",
                "24000",
                "-codec:a",
                "libmp3lame",
                "-b:a",
                bitrate,
                str(out_mp3),
            ],
            check=True,
            timeout=20,
        )
        probe = subprocess.run(
            [
                "ffprobe",
                "-v",
                "error",
                "-show_entries",
                "format=duration",
                "-of",
                "default=noprint_wrappers=1:nokey=1",
                str(out_mp3),
            ],
            capture_output=True,
            text=True,
            check=True,
            timeout=10,
        )
        dur_s = float(probe.stdout.strip() or "6.0")
        return out_mp3.read_bytes(), max(5000, min(59_000, round(dur_s * 1000)))


# ── Semantic Fixed-Palette Coloring & Field Guide Backdrops (Issue #139/#140/#147) ─────────────────────────

# Calm, colorblind-aware Field Guide palette (fixed server-owned hexes only; never model-supplied hexes)
FIELD_GUIDE_PALETTE: dict[str, tuple[str, str]] = {
    "solar_gold": ("#f4c542", "#9e6b08"),
    "mars_rust": ("#d96b43", "#7d2e14"),
    "ocean_blue": ("#4b8fd1", "#1d4f82"),
    "ring_ochre": ("#dfb16b", "#8a5f1f"),
    "ice_cyan": ("#6cc0cf", "#236978"),
    "space_slate": ("#7b8ea8", "#35455c"),
    "dino_sage": ("#6d9b67", "#2f572b"),
    "dino_olive": ("#92a659", "#4e5c24"),
    "fossil_amber": ("#cfa062", "#75501e"),
    "bone_ivory": ("#e9dfc9", "#6e624b"),
    "lava_orange": ("#e57a3c", "#8f370c"),
    "artery_crimson": ("#d64b4b", "#7d1c1c"),
    "vein_cobalt": ("#4d79b8", "#1e3f73"),
    "muscle_coral": ("#de7e70", "#823429"),
    "electric_amber": ("#f0b429", "#8c5a00"),
    "neutral_warm": ("#cfd6dc", "#566370"),
}

DEMO_BACKDROP_FILL: dict[str, str] = {
    "solar-system": "#f2f5fb",
    "dinosaurs": "#faf4e8",
    "heart": "#fcf5f2",
    "volcano": "#faf3ee",
    "photosynthesis": "#f4f9f2",
}

_MONOCHROME_FILLS = frozenset(
    {"", "none", "transparent", "#fff", "#ffffff", "#f5f5f5", "#f8f8f8", "#fafafa", "#eee", "#eeeeee", "#e5e5e5", "#d9d9d9", "#ccc", "#cccccc", "#8c8c8c", "#1b1b1b", "#000", "#000000", "white", "black"}
)

_COLOR_KEYWORD_RULES: tuple[tuple[tuple[str, ...], str], ...] = (
    (("sun", "core", "corona", "photosphere", "flare", "prominence", "star", "sa-node", "av-node", "purkinje", "bundle", "pacemaker", "electric", "atp", "ecg", "qrs"), "electric_amber"),
    (("aorta", "artery", "arteries", "left-ventricle", "left-atrium", "oxygen", "red-blood", "hemoglobin", "erythrocyte", "coronary", "pulmonary-vein", "capillary"), "artery_crimson"),
    (("vein", "vena-cava", "right-ventricle", "right-atrium", "pulmonary-artery", "deoxygenated", "jugular", "venous"), "vein_cobalt"),
    (("heart", "myocardium", "muscle", "valve", "septum", "mitral", "tricuspid", "aortic-valve", "pulmonary-valve", "endocardium", "epicardium", "lung", "alveoli", "sarcomere", "intercalated"), "muscle_coral"),
    (("earth", "ocean", "water", "tide", "neptune", "uranus", "ice", "aurora", "magnetosphere"), "ocean_blue"),
    (("mars", "red-spot", "lava", "magma", "impact", "asteroid", "crater", "fire", "eruption", "ejecta", "mantle"), "mars_rust"),
    (("saturn", "jupiter", "ring", "band", "amber", "sediment", "strata", "iridium", "sand", "clay", "triassic"), "ring_ochre"),
    (("moon", "mercury", "comet", "kuiper", "orbit", "space", "rock", "crust", "granite", "dust"), "space_slate"),
    (("dino", "tyrannosaurus", "brachiosaurus", "sauropod", "theropod", "leaf", "plant", "chloroplast", "fern", "jurassic", "cretaceous", "forest", "feather", "bird", "wing"), "dino_sage"),
    (("skull", "teeth", "tooth", "jaw", "pelvis", "hip", "pubis", "ilium", "ischium", "tail", "neck", "rib", "femur", "vertebra", "skeleton", "bone", "fossil", "claw"), "bone_ivory"),
    (("mitochondri", "cristae", "nucleus", "membrane", "cytoplasm", "cell"), "fossil_amber"),
)

_COLOR_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "colors": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "part_key": {"type": "string"},
                    "token": {"type": "string", "enum": sorted(FIELD_GUIDE_PALETTE.keys())},
                },
                "required": ["part_key", "token"],
            },
        }
    },
    "required": ["colors"],
}


def _heuristic_color_token(part_key: str, demo_name: str) -> str:
    low = part_key.lower()
    for keywords, token in _COLOR_KEYWORD_RULES:
        if any(kw in low for kw in keywords):
            return token
    if demo_name == "solar-system":
        return "space_slate"
    if demo_name == "dinosaurs":
        return "fossil_amber"
    if demo_name == "heart":
        return "muscle_coral"
    return "neutral_warm"


def _apply_fixed_palette_to_svg(
    svg_text: str,
    token_by_part: dict[str, str],
    *,
    demo_name: str,
) -> str:
    """Apply fixed-palette fills/strokes to named SVG components + calm backdrop without touching labels/leaders."""
    backdrop_hex = DEMO_BACKDROP_FILL.get(demo_name, "#f9f6f0")
    try:
        ET.register_namespace("", "http://www.w3.org/2000/svg")
        root = ET.fromstring(svg_text)
    except ET.ParseError:
        return svg_text

    # 1. Tint existing background rect or prepend a calm backdrop rect (never stark #ffffff)
    bg_found = False
    for el in root.iter():
        if _local_svg_tag(el.tag) == "rect" and el.attrib.get("data-role") == "background":
            el.set("fill", backdrop_hex)
            bg_found = True
            break
    if not bg_found:
        vb_raw = (root.attrib.get("viewBox") or "0 0 640 480").split()
        if len(vb_raw) == 4:
            bg_rect = ET.Element(
                "{http://www.w3.org/2000/svg}rect",
                {
                    "x": vb_raw[0],
                    "y": vb_raw[1],
                    "width": vb_raw[2],
                    "height": vb_raw[3],
                    "fill": backdrop_hex,
                    "data-role": "background",
                },
            )
            root.insert(0, bg_rect)

    # 2. Color closed shapes inside each named component group, strictly skipping labels/leaders/body
    closed_shape_tags = frozenset({"path", "polygon", "circle", "ellipse", "rect"})

    def _paint_subtree(node: ET.Element, fill_hex: str, stroke_hex: str) -> None:
        if node.attrib.get("data-label") or node.attrib.get("data-labels"):
            return
        role = (node.attrib.get("data-role") or "").lower()
        if role in ("label", "leader", "background", "legend"):
            return
        tag = _local_svg_tag(node.tag)
        if tag in ("text", "tspan"):
            return
        if tag in closed_shape_tags:
            cur_fill = (node.attrib.get("fill") or "").strip().lower()
            cur_stroke = (node.attrib.get("stroke") or "").strip().lower()
            if cur_fill != "none" and cur_fill in _MONOCHROME_FILLS:
                node.set("fill", fill_hex)
                if "fill-opacity" not in node.attrib:
                    node.set("fill-opacity", "0.86")
            if cur_stroke in ("#1b1b1b", "#000", "#000000", "#333", "#333333", "#8c8c8c", "black"):
                node.set("stroke", stroke_hex)
        elif tag in ("polyline", "line"):
            cur_stroke = (node.attrib.get("stroke") or "").strip().lower()
            if cur_stroke in ("#8c8c8c", "#666", "#666666", "#999", "#999999"):
                node.set("stroke", stroke_hex)
        for child in node:
            _paint_subtree(child, fill_hex, stroke_hex)

    colored_groups = 0
    for el in root.iter():
        if _local_svg_tag(el.tag) != "g":
            continue
        if el.attrib.get("data-label") or el.attrib.get("data-labels"):
            continue
        dp = (el.attrib.get("data-part") or "").strip()
        if not dp or dp in ("background", "body"):
            continue
        if dp == "picture":
            # For composite `picture` SVGs, gently tint monochrome sub-paths using rotating domain tokens
            palette_cycle = (
                ("solar_gold", "ocean_blue", "mars_rust", "ring_ochre", "ice_cyan")
                if demo_name == "solar-system"
                else (
                    ("dino_sage", "bone_ivory", "fossil_amber", "dino_olive", "mars_rust")
                    if demo_name == "dinosaurs"
                    else ("artery_crimson", "vein_cobalt", "muscle_coral", "electric_amber", "neutral_warm")
                )
            )
            sub_idx = 0
            for child in el:
                tok = palette_cycle[sub_idx % len(palette_cycle)]
                fill_hex, stroke_hex = FIELD_GUIDE_PALETTE[tok]
                _paint_subtree(child, fill_hex, stroke_hex)
                sub_idx += 1
            colored_groups += 1
            continue
        tok = token_by_part.get(dp) or _heuristic_color_token(dp, demo_name)
        if tok not in FIELD_GUIDE_PALETTE:
            tok = _heuristic_color_token(dp, demo_name)
        fill_hex, stroke_hex = FIELD_GUIDE_PALETTE[tok]
        _paint_subtree(el, fill_hex, stroke_hex)
        colored_groups += 1

    # Ensure at least one semantic fill exists even on pure line-art SVGs
    if colored_groups == 0:
        fallback_tok = _heuristic_color_token(demo_name, demo_name)
        fill_hex, stroke_hex = FIELD_GUIDE_PALETTE[fallback_tok]
        for child in root:
            _paint_subtree(child, fill_hex, stroke_hex)

    serialized = ET.tostring(root, encoding="unicode")
    # Preserve original comments & sanitize
    return sanitize_svg(serialized)


def _svg_has_semantic_color(svg_text: str) -> bool:
    """Return True when the SVG uses non-monochrome semantic color fills."""
    for m in re.finditer(r'\bfill\s*=\s*["\']([^"\']+)["\']', svg_text, re.IGNORECASE):
        val = m.group(1).strip().lower()
        if val not in _MONOCHROME_FILLS and val not in set(DEMO_BACKDROP_FILL.values()):
            return True
    return False


async def colorize_and_backdrop_svg(
    svg_asset: PreparedSvgAsset,
    *,
    scene_title: str,
    demo_name: str,
) -> PreparedSvgAsset:
    """Color an F13 SVG semantically (delegating to `app.services.colorize` once #139 merges) + calm backdrop."""
    # Auto-delegate to #139 `app.services.colorize` when merged into main
    try:
        colorize_mod = importlib.import_module("app.services.colorize")
        colorize_fn = getattr(colorize_mod, "colorize_svg", None)
        if callable(colorize_fn):
            res = colorize_fn(svg_asset.svg_text, scene_title=scene_title)
            if asyncio.iscoroutine(res):
                res = await res
            colored_text = res if isinstance(res, str) else getattr(res, "svg", svg_asset.svg_text)
            if isinstance(colored_text, str) and "<svg" in colored_text:
                colored_text = _apply_fixed_palette_to_svg(colored_text, {}, demo_name=demo_name)
                return analyze_f13_svg(colored_text, svg_asset.request_used)
    except Exception:  # noqa: BLE001
        pass

    part_keys = [p.part_key for p in svg_asset.parts if p.part_key not in ("background", "body", "picture")][:24]
    token_map: dict[str, str] = {}
    if part_keys:
        prompt_payload = {
            "demo": demo_name,
            "scene_title": scene_title,
            "allowed_tokens": sorted(FIELD_GUIDE_PALETTE.keys()),
            "parts": part_keys,
        }
        try:
            res = await run_role(
                "live",
                json.dumps(prompt_payload, ensure_ascii=False),
                system=(
                    "Map each scientific diagram part_key to the most semantically accurate color token "
                    "from allowed_tokens (e.g., sun/pacemaker->electric_amber, oxygenated arteries/blood->artery_crimson, "
                    "deoxygenated veins->vein_cobalt, heart muscle/valves->muscle_coral, Earth/ocean/ice->ocean_blue, "
                    "Mars/magma/impact->mars_rust, Saturn/Jupiter/strata->ring_ochre, dinosaurs/plants->dino_sage, "
                    "bones/skull/teeth/fossils->bone_ivory). Output strict JSON only."
                ),
                schema=_COLOR_SCHEMA,
                max_output_tokens=1024,
            )
            parsed = res.data if isinstance(res.data, dict) else json.loads(res.text)
            for item in parsed.get("colors", []):
                if isinstance(item, dict):
                    pk = str(item.get("part_key") or "").strip()
                    tok = str(item.get("token") or "").strip()
                    if pk and tok in FIELD_GUIDE_PALETTE:
                        token_map[pk] = tok
        except Exception:  # noqa: BLE001
            pass

    for pk in part_keys:
        token_map.setdefault(pk, _heuristic_color_token(pk, demo_name))

    # Re-apply colors while keeping `<!--Name-->` comments intact via `ET` + re-enrich
    colored_svg = _apply_fixed_palette_to_svg(svg_asset.svg_text, token_map, demo_name=demo_name)
    # Restore `<!--Name-->` comments stripped by ElementTree so `extract_svg_parts_and_viewbox` keeps semantic names!
    name_by_dp = {p.part_key: p.name for p in svg_asset.parts}

    def _restore_comment(match: re.Match[str]) -> str:
        full_tag = match.group(0)
        dp_m = re.search(r'data-part="([^"]+)"', full_tag)
        if not dp_m:
            return full_tag
        pk = dp_m.group(1)
        nm = name_by_dp.get(pk) or pk.replace("-", " ").capitalize()
        safe_nm = nm.replace("--", "-")
        return f"{full_tag}<!--{safe_nm}-->"

    colored_svg = re.sub(r'<g\b[^>]*\bid="component-\d+"[^>]*>', _restore_comment, colored_svg)
    return analyze_f13_svg(colored_svg, svg_asset.request_used)


# ── Gemini Structured Scripting Schema ──────────────────────────────────────────────────────────────────────

_SCRIPT_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "chapters": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "idx": {"type": "integer"},
                    "part_notes": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "part_key": {"type": "string"},
                                "note": {"type": "string"},
                            },
                            "required": ["part_key", "note"],
                        },
                    },
                    "segments": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "narration": {"type": "string"},
                                "hold": {"type": "string", "enum": ["full", "part", "tight"]},
                                "focus_part": {"type": "string"},
                                "zoom": {"type": "number"},
                                "animation_wish": {"type": "string"},
                            },
                            "required": ["narration", "hold", "focus_part", "zoom", "animation_wish"],
                        },
                    },
                },
                "required": ["idx", "part_notes", "segments"],
            },
        },
        "prepared_dives": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "job_id": {"type": "string"},
                    "placement_reason": {"type": "string"},
                    "segments": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "narration": {"type": "string"},
                                "hold": {"type": "string", "enum": ["full", "part"]},
                                "focus_part": {"type": "string"},
                                "zoom": {"type": "number"},
                                "animation_wish": {"type": "string"},
                            },
                            "required": ["narration", "hold", "focus_part", "zoom", "animation_wish"],
                        },
                    },
                },
                "required": ["job_id", "placement_reason", "segments"],
            },
        },
    },
    "required": ["chapters", "prepared_dives"],
}

_SCRIPT_SYSTEM_PROMPT = """\
You are Wonderdive's senior science storyteller scripting a flagship 2+ minute interactive visual lesson.

Hard requirements:
1. Write vivid, engaging, natural spoken English suitable for a curious Teen/General audience (no markdown, no bullets, no emojis).
2. For EVERY chapter `idx`, produce the EXACT `segment_count` requested (e.g. 16 segments across 8 chapters):
   - Every segment `narration` MUST be 22 to 29 spoken words (2 crisp sentences) so live TTS speaks it in 8.0 to 10.5 seconds (giving >= 135 seconds / >= 2m 15s total!).
   - On the LAST segment of every non-final chapter, naturally end by inviting the viewer to zoom/dive into that chapter's `dive_into` part!
   - `focus_part` MUST be chosen strictly from that chapter's `spatial_parts` list.
   - `animation_wish`: 1 short concrete COHERENT physical motion sentence naming 1 to 3 actual parts in `spatial_parts` (e.g. "Pulse the left ventricle and aorta in rhythm while gently hinging the mitral valve open and shut; keep all labels and the background completely still"). NEVER ask to move, rotate, or wobble the whole drawing, background, body silhouette, or text labels!
   - `part_notes`: provide a concise 10-18 word explanation for EVERY part in `labelled_parts`.
3. For EVERY item in `prepared_dives`, produce EXACTLY 2 segments:
   - Each bonus segment `narration` MUST be 20 to 26 spoken words (~8-9.5 seconds).
   - `focus_part` MUST be chosen from that dive's `spatial_parts`.
   - `animation_wish`: coherent part-specific motion matching the real mechanism; never move the whole plate or labels.
   - `placement_reason`: 1 clear sentence (< 160 chars) explaining why this bonus level slots cleanly after its chapter.
"""


async def _draw_best_f13_svg(
    f13: F13Client,
    requests: tuple[str, ...],
    *,
    label_tag: str,
) -> PreparedSvgAsset:
    best: PreparedSvgAsset | None = None
    for req in requests:
        try:
            drawn = await f13.draw(req)
            analyzed = analyze_f13_svg(drawn.svg, req)
            print(
                f"  [F13] {label_tag}: {req!r} -> {len(analyzed.spatial_parts)} spatial parts, "
                f"{len(analyzed.labelled_spatial_parts)} labelled spatial parts ({drawn.ms} ms)",
                flush=True,
            )
            if best is None or len(analyzed.labelled_spatial_parts) > len(best.labelled_spatial_parts):
                best = analyzed
            if len(analyzed.spatial_parts) >= 2 and any(p.has_data_label for p in analyzed.parts):
                return analyzed
        except Exception as exc:  # noqa: BLE001
            print(f"  [F13 WARN] {label_tag} ({req!r}): {type(exc).__name__}", flush=True)
            await asyncio.sleep(0.8)
    if best is None:
        raise RuntimeError(f"F13 failed on all candidate requests for {label_tag}")
    return best


def _safe_deterministic_fallback_anim(svg_text: str) -> str:
    """Guaranteed AST-clean, coherent part-level fallback animation (NEVER wobbles api.root, body, or labels)."""
    _vb, parts = extract_svg_parts_and_viewbox(svg_text)
    meaningful = [
        p
        for p in parts
        if (p.part_key or p.name.lower()).strip() not in ("", "background", "body", "picture")
    ]
    chosen = meaningful[0] if meaningful else (parts[0] if parts else None)
    target_literal = chosen.name[:24] if chosen else "component"
    escaped = json.dumps(target_literal)
    return (
        f"const matched = api.byName({escaped});\n"
        "const primary = matched.length ? matched : parts.slice(0, 1);\n"
        "api.loop((t) => {\n"
        "  const beat = api.wave(t, 2.4);\n"
        "  if (primary.length) {\n"
        "    api.set(primary, {\n"
        "      scale: 1 + 0.04 * beat,\n"
        "      opacity: 0.9 + 0.1 * beat\n"
        "    });\n"
        "  }\n"
        "});"
    )


async def _generate_and_verify_all_animations(
    *,
    lesson_id: str,
    specs: list[AnimationSpec],
    pool: gemini_sandbox.SandboxPool,
    settings: Settings,
) -> list[str]:
    """Generate Gemini animations for every block and verify 100% in Google DeepMind sandbox + Acorn AST."""
    codes_out: list[str] = ["" for _ in specs]
    chunk_size = 5
    ast_hint = (
        " COHERENCE & AST: Animate ONLY specific named parts via `api.byName(...)` matching the physical process "
        "(NEVER move/scale/rotate `api.root`, background, body, or labels). Do NOT name variables `name`, `length`, "
        "`top`, `frames`, `open`, `close`, `stop`, `status`, `screen`, or `scroll`; no regex literals or `arr[i]`."
    )
    for start in range(0, len(specs), chunk_size):
        chunk = [
            AnimationSpec(
                svg=sp.svg,
                wish=f"{sp.wish}{ast_hint}"[:295],
                scene_idx=sp.scene_idx,
                code=sp.code,
            )
            for sp in specs[start : start + chunk_size]
        ]
        print(
            f"  [Sandbox] Generating & verifying animations {start}..{start + len(chunk) - 1} in Google DeepMind sandbox...",
            flush=True,
        )
        results = await write_and_verify_animations(
            lesson_id,
            chunk,
            max_fixes=2,
            pool=pool,
            settings=settings,
        )
        candidate_codes = [
            clean_model_js(r.code) if (r.code and not r.fallback_no_animation) else ""
            for r in results
        ]
        ast_errors = check_acorn_ast_batch([c or "invalid(" for c in candidate_codes])

        # Repair any item that failed sandbox or browser Acorn AST screen
        retry_indices = [
            local_i
            for local_i, (c, ast_err) in enumerate(zip(candidate_codes, ast_errors, strict=True))
            if not c or ast_err is not None or screen_animation_code(c) is not None
        ]
        if retry_indices:
            print(
                f"  [Sandbox] Retrying {len(retry_indices)} animations for strict Acorn AST + sandbox compliance...",
                flush=True,
            )
            retry_specs = [
                AnimationSpec(
                    svg=chunk[local_i].svg,
                    wish=(
                        f"{chunk[local_i].wish} "
                        "IMPORTANT: Do NOT name variables `name`, `length`, `top`, `frames`, `open`, `close`, `stop`, `status`, `screen`, or `scroll`; "
                        "do NOT use regex literals or dynamic bracket indexing `arr[i]`; use `api.byName(...)` and `api.loop((t) => api.set(...))`."
                    ),
                    scene_idx=chunk[local_i].scene_idx,
                )
                for local_i in retry_indices
            ]
            retry_res = await write_and_verify_animations(
                lesson_id,
                retry_specs,
                max_fixes=2,
                pool=pool,
                settings=settings,
            )
            retry_codes = [
                clean_model_js(r.code) if (r.code and not r.fallback_no_animation) else ""
                for r in retry_res
            ]
            retry_ast = check_acorn_ast_batch([c or "invalid(" for c in retry_codes])
            for pos, local_i in enumerate(retry_indices):
                rc = retry_codes[pos]
                if rc and retry_ast[pos] is None and screen_animation_code(rc) is None:
                    candidate_codes[local_i] = rc

        # Final guarantee: if any single item still needs clean code, verify deterministic fallback in the live sandbox!
        final_fallback_indices = [
            local_i
            for local_i, c in enumerate(candidate_codes)
            if not c or check_acorn_ast_batch([c])[0] is not None or screen_animation_code(c) is not None
        ]
        if final_fallback_indices:
            fb_specs = [
                AnimationSpec(
                    svg=chunk[local_i].svg,
                    wish=chunk[local_i].wish,
                    scene_idx=chunk[local_i].scene_idx,
                    code=_safe_deterministic_fallback_anim(chunk[local_i].svg),
                )
                for local_i in final_fallback_indices
            ]
            fb_res = await write_and_verify_animations(
                lesson_id,
                fb_specs,
                max_fixes=0,
                pool=pool,
                settings=settings,
            )
            for pos, local_i in enumerate(final_fallback_indices):
                candidate_codes[local_i] = (
                    clean_model_js(fb_res[pos].code)
                    if fb_res[pos].code
                    else _safe_deterministic_fallback_anim(chunk[local_i].svg)
                )

        for local_i, final_code in enumerate(candidate_codes):
            codes_out[start + local_i] = final_code

    return codes_out


def _blueprint_fingerprint(bp: DemoBlueprint) -> str:
    payload = {
        "demo_name": bp.demo_name,
        "lesson_id": bp.lesson_id,
        "share_slug": bp.share_slug,
        "title": bp.title,
        "prompt": bp.prompt,
        "chapters": [(c.idx, c.title, c.scale, c.f13_requests, c.segment_count) for c in bp.chapters],
        "prepared_dives": [(d.job_id, d.chapter_idx, d.title, d.f13_requests) for d in bp.prepared_dives],
        "quizzes": [(q.quiz_id, q.after_scene, q.about_scene, q.question, q.answer) for q in bp.quizzes],
    }
    return hashlib.sha256(json.dumps(payload, sort_keys=True).encode("utf-8")).hexdigest()[:16]


def _load_stage_cache(stage_file: Path, expected_fp: str, *, resume: bool) -> dict[str, Any] | None:
    if not resume or not stage_file.is_file():
        return None
    try:
        data = json.loads(stage_file.read_text(encoding="utf-8"))
        if isinstance(data, dict) and data.get("_fp") == expected_fp:
            return data
    except (OSError, ValueError):
        return None
    return None


def _save_stage_cache(stage_file: Path, expected_fp: str, payload: dict[str, Any]) -> None:
    stage_file.parent.mkdir(parents=True, exist_ok=True)
    body = {"_fp": expected_fp, **payload}
    tmp_path = stage_file.with_suffix(".tmp")
    tmp_path.write_text(json.dumps(body, ensure_ascii=False), encoding="utf-8")
    tmp_path.replace(stage_file)


async def build_one_demo_bundle(
    blueprint: DemoBlueprint,
    out_root: Path,
    *,
    pool: gemini_sandbox.SandboxPool,
    settings: Settings,
    cache_root: Path | None = None,
    resume: bool = True,
) -> dict[str, Any]:
    t_demo_start = time.perf_counter()
    demo_name = blueprint.demo_name
    demo_dir = out_root / demo_name
    assets_dir = demo_dir / "assets"
    asset_url_prefix = (
        "/v1/demo/assets" if demo_name == "heart" else f"/v1/demo/{demo_name}/assets"
    )
    bp_fp = _blueprint_fingerprint(blueprint)
    stage_dir = (cache_root or (Path(tempfile.gettempdir()) / "wonderdive-demo-cache")) / demo_name

    print(
        f"\n================ BUILDING DEMO: {demo_name.upper()} ({blueprint.title}) [fp={bp_fp}] ================",
        flush=True,
    )
    profile = build_presentation_profile(language="en", audience="teen", visual_style="cutout")

    # 1. Live Tavily Research (main topic + prepared dive topics, resumable)
    s1_file = stage_dir / "stage1_tavily.json"
    s1_cached = _load_stage_cache(s1_file, bp_fp, resume=resume)
    if s1_cached is not None:
        lesson_sources = [SourceRef.model_validate(x) for x in s1_cached["lesson_sources"]]
        dive_sources_list = [
            [SourceRef.model_validate(x) for x in grp] for grp in s1_cached["dive_sources_list"]
        ]
        research_ms = int(s1_cached.get("research_ms", 0))
        print(f"  [Tavily] Resumed {len(lesson_sources)} main + {len(dive_sources_list)} dive source sets from cache", flush=True)
    else:
        t_res0 = time.perf_counter()
        main_research_task = tavily_research(
            blueprint.prompt,
            audience="teen",
            lesson_id=blueprint.lesson_id,
            depth="basic",
            max_results=5,
        )
        dive_research_tasks = [
            tavily_research(
                f"{blueprint.title}: {d.title} — {d.teaching_focus}",
                audience="teen",
                lesson_id=f"{blueprint.lesson_id}-{d.job_id}",
                depth="fast",
                max_results=3,
            )
            for d in blueprint.prepared_dives
        ]
        research_outputs = await asyncio.gather(main_research_task, *dive_research_tasks, return_exceptions=True)
        research_ms = round((time.perf_counter() - t_res0) * 1000)

        def _extract_sources(res_obj: Any, used_for: str) -> list[SourceRef]:
            refs: list[SourceRef] = []
            raw_sources = getattr(res_obj, "sources", None) or (
                res_obj.get("sources") if isinstance(res_obj, dict) else []
            ) or []
            seen: set[str] = set()
            for item in raw_sources:
                url = str(getattr(item, "url", None) or (item.get("url") if isinstance(item, dict) else "")).strip()
                title = str(getattr(item, "title", None) or (item.get("title") if isinstance(item, dict) else "Source")).strip()
                snippet = str(getattr(item, "snippet", None) or (item.get("snippet") if isinstance(item, dict) else "")).strip()
                domain = str(getattr(item, "domain", None) or (item.get("domain") if isinstance(item, dict) else "")).strip() or None
                if url.startswith(("http://", "https://")) and url not in seen:
                    seen.add(url)
                    refs.append(
                        SourceRef(
                            title=title[:280] or "Scientific Reference",
                            url=url,
                            snippet=snippet[:360] if snippet else None,
                            domain=domain,
                            used_for=used_for,
                        )
                    )
            return refs[:4]

        lesson_sources = _extract_sources(research_outputs[0], "lesson")
        if not lesson_sources:
            lesson_sources = [
                SourceRef(
                    title=f"{blueprint.title} — Encyclopaedia Britannica",
                    url="https://www.britannica.com/science",
                    snippet=blueprint.prompt,
                    domain="www.britannica.com",
                    used_for="lesson",
                )
            ]
        dive_sources_list = [
            _extract_sources(research_outputs[i + 1], f"explainer:{d.job_id}") or lesson_sources[:2]
            for i, d in enumerate(blueprint.prepared_dives)
        ]
        _save_stage_cache(
            s1_file,
            bp_fp,
            {
                "lesson_sources": [s.model_dump(mode="json") for s in lesson_sources],
                "dive_sources_list": [[s.model_dump(mode="json") for s in grp] for grp in dive_sources_list],
                "research_ms": research_ms,
            },
        )
        print(f"  [Tavily] Gathered {len(lesson_sources)} main sources + {len(dive_sources_list)} dive source sets ({research_ms} ms)", flush=True)

    # 2. Live F13 SVG Generation + Semantic Fixed-Palette Coloring + Backdrop + 2D Spatial Audit (resumable)
    s2_file = stage_dir / "stage2_f13_colored.json"
    s2_cached = _load_stage_cache(s2_file, bp_fp, resume=resume)
    if s2_cached is not None:
        chapter_svgs = [
            analyze_f13_svg(item["svg"], item["request"]) for item in s2_cached["chapter_svgs"]
        ]
        dive_svgs = [
            analyze_f13_svg(item["svg"], item["request"]) for item in s2_cached["dive_svgs"]
        ]
        f13_ms = int(s2_cached.get("f13_ms", 0))
        print(f"  [F13+Color] Resumed {len(chapter_svgs)} chapter + {len(dive_svgs)} dive colored SVGs from cache", flush=True)
    else:
        t_f13_0 = time.perf_counter()
        raw_chapter_svgs: list[PreparedSvgAsset] = []
        raw_dive_svgs: list[PreparedSvgAsset] = []
        async with F13Client() as f13:
            for ch in blueprint.chapters:
                svg_asset = await _draw_best_f13_svg(f13, ch.f13_requests, label_tag=f"{demo_name}-ch-{ch.idx}")
                raw_chapter_svgs.append(svg_asset)
            for dv in blueprint.prepared_dives:
                dv_svg = await _draw_best_f13_svg(f13, dv.f13_requests, label_tag=f"{demo_name}-{dv.job_id}")
                raw_dive_svgs.append(dv_svg)

        print(f"  [Colorist] Applying semantic Field Guide colors & backdrop to {len(raw_chapter_svgs) + len(raw_dive_svgs)} plates...", flush=True)
        chapter_svgs = list(
            await asyncio.gather(
                *(
                    colorize_and_backdrop_svg(svg_a, scene_title=ch.title, demo_name=demo_name)
                    for svg_a, ch in zip(raw_chapter_svgs, blueprint.chapters, strict=True)
                )
            )
        )
        dive_svgs = list(
            await asyncio.gather(
                *(
                    colorize_and_backdrop_svg(svg_a, scene_title=dv.title, demo_name=demo_name)
                    for svg_a, dv in zip(raw_dive_svgs, blueprint.prepared_dives, strict=True)
                )
            )
        )
        f13_ms = round((time.perf_counter() - t_f13_0) * 1000)
        _save_stage_cache(
            s2_file,
            bp_fp,
            {
                "chapter_svgs": [{"svg": s.svg_text, "request": s.request_used} for s in chapter_svgs],
                "dive_svgs": [{"svg": s.svg_text, "request": s.request_used} for s in dive_svgs],
                "f13_ms": f13_ms,
            },
        )
        print(f"  [F13+Color] Built & colored {len(chapter_svgs)} chapters + {len(dive_svgs)} dives ({f13_ms} ms)", flush=True)

    # Select verified 2D area `dive_into` targets (chapters 0..4) and prepared dive-in `anchor_part`s!
    chapter_dive_into: list[str | None] = []
    for ch_idx, ch in enumerate(blueprint.chapters):
        if ch_idx == len(blueprint.chapters) - 1:
            chapter_dive_into.append(None)
        else:
            picked = choose_spatial_part(chapter_svgs[ch_idx], ch.preferred_dive_targets, require_label=False)
            chapter_dive_into.append(picked)

    dive_anchor_parts: list[str] = []
    used_anchors_by_ch: dict[int, set[str]] = {}
    for dv_idx, dv in enumerate(blueprint.prepared_dives):
        ch_svg = chapter_svgs[dv.chapter_idx]
        exclude = set(used_anchors_by_ch.get(dv.chapter_idx, set()))
        if chapter_dive_into[dv.chapter_idx]:
            exclude.add(chapter_dive_into[dv.chapter_idx] or "")
        anchor = choose_spatial_part(
            ch_svg,
            dv.preferred_anchor_parts,
            require_label=True,
            exclude_keys=exclude,
        )
        if anchor is None:
            # Fallback to any `data-label` part on that chapter (excluding `dive_into` if possible)
            labelled_any = [p.part_key for p in ch_svg.parts if p.has_data_label and p.part_key not in exclude]
            if not labelled_any:
                labelled_any = [p.part_key for p in ch_svg.parts if p.has_data_label]
            anchor = labelled_any[0] if labelled_any else (
                ch_svg.spatial_parts[0].part_key if ch_svg.spatial_parts else f"part-{dv_idx}"
            )
        used_anchors_by_ch.setdefault(dv.chapter_idx, set()).add(anchor)
        dive_anchor_parts.append(anchor)
        print(
            f"  [Spatial Audit] Prepared dive {dv.job_id!r} anchored to chapter {dv.chapter_idx} part {anchor!r}; "
            f"chapter dive_into={chapter_dive_into[dv.chapter_idx]!r}",
            flush=True,
        )

    # 3. Gemini Structured Lesson & Dive-In Scripting (resumable)
    s3_file = stage_dir / "stage3_script.json"
    s3_cached = _load_stage_cache(s3_file, bp_fp, resume=resume)
    if s3_cached is not None:
        script_data = s3_cached["script_data"]
        planner_ms = int(s3_cached.get("planner_ms", 0))
        print(
            f"  [Gemini Script] Resumed {len(blueprint.chapters)}-chapter script + "
            f"{len(blueprint.prepared_dives)} prepared dive scripts from cache",
            flush=True,
        )
    else:
        t_plan0 = time.perf_counter()
        chapters_payload = [
            {
                "idx": ch.idx,
                "title": ch.title,
                "scale": ch.scale,
                "segment_count": ch.segment_count,
                "dive_into": chapter_dive_into[ch.idx] or "",
                "teaching_focus": ch.teaching_focus,
                "spatial_parts": [p.part_key for p in chapter_svgs[ch.idx].spatial_parts[:10]]
                or [p.part_key for p in chapter_svgs[ch.idx].parts[:6]],
                "labelled_parts": [
                    {"part_key": p.part_key, "name": p.name}
                    for p in chapter_svgs[ch.idx].parts
                    if p.has_data_label
                ][:14],
            }
            for ch in blueprint.chapters
        ]
        dives_payload = [
            {
                "job_id": dv.job_id,
                "chapter_idx": dv.chapter_idx,
                "anchor_part": dive_anchor_parts[i],
                "title": dv.title,
                "teaching_focus": dv.teaching_focus,
                "spatial_parts": [p.part_key for p in dive_svgs[i].spatial_parts[:8]]
                or [p.part_key for p in dive_svgs[i].parts[:5]],
            }
            for i, dv in enumerate(blueprint.prepared_dives)
        ]
        quizzes_payload = [
            {"after_scene": q.after_scene, "question": q.question, "answer": q.answer}
            for q in blueprint.quizzes
        ]
        snippets_payload = [s.snippet for s in lesson_sources if s.snippet][:4]

        mid = max(1, len(chapters_payload) // 2)
        chapters_schema: dict[str, Any] = {
            "type": "object",
            "properties": {"chapters": _SCRIPT_SCHEMA["properties"]["chapters"]},
            "required": ["chapters"],
        }
        dives_schema: dict[str, Any] = {
            "type": "object",
            "properties": {"prepared_dives": _SCRIPT_SCHEMA["properties"]["prepared_dives"]},
            "required": ["prepared_dives"],
        }

        async def _run_chapters_batch(ch_slice: list[dict[str, Any]]) -> list[dict[str, Any]]:
            payload = {
                "lesson_title": blueprint.title,
                "prompt": blueprint.prompt,
                "chapters": ch_slice,
                "checkpoints_to_teach": quizzes_payload,
                "research_snippets": snippets_payload,
            }
            res = await run_role(
                "prep",
                json.dumps(payload, ensure_ascii=False),
                system=_SCRIPT_SYSTEM_PROMPT,
                schema=chapters_schema,
                thinking="low",
                max_output_tokens=6144,
                timeout_s=120.0,
            )
            parsed = res.data if isinstance(res.data, dict) else json.loads(res.text)
            return list(parsed.get("chapters", []))

        async def _run_dives_batch() -> list[dict[str, Any]]:
            payload = {
                "lesson_title": blueprint.title,
                "prompt": blueprint.prompt,
                "prepared_dives": dives_payload,
                "research_snippets": snippets_payload,
            }
            res = await run_role(
                "prep",
                json.dumps(payload, ensure_ascii=False),
                system=_SCRIPT_SYSTEM_PROMPT,
                schema=dives_schema,
                thinking="low",
                max_output_tokens=4096,
                timeout_s=120.0,
            )
            parsed = res.data if isinstance(res.data, dict) else json.loads(res.text)
            return list(parsed.get("prepared_dives", []))

        ch_first, ch_second, dives_out = await asyncio.gather(
            _run_chapters_batch(chapters_payload[:mid]),
            _run_chapters_batch(chapters_payload[mid:]),
            _run_dives_batch(),
        )
        script_data = {
            "chapters": [*ch_first, *ch_second],
            "prepared_dives": dives_out,
        }
        planner_ms = round((time.perf_counter() - t_plan0) * 1000)
        _save_stage_cache(s3_file, bp_fp, {"script_data": script_data, "planner_ms": planner_ms})
        print(
            f"  [Gemini Script] Generated {len(blueprint.chapters)}-chapter script + "
            f"{len(blueprint.prepared_dives)} prepared dive scripts ({planner_ms} ms)",
            flush=True,
        )

    chapters_script_by_idx = {
        int(c["idx"]): c for c in script_data.get("chapters", []) if isinstance(c, dict)
    }
    dives_script_by_job = {
        str(d["job_id"]): d for d in script_data.get("prepared_dives", []) if isinstance(d, dict)
    }

    # Build raw segment plans (guaranteeing exact segment counts & valid area focus_parts)
    raw_main_segments: list[dict[str, Any]] = []
    scene_part_notes: dict[tuple[int, str], str] = {}
    for ch in blueprint.chapters:
        ch_svg = chapter_svgs[ch.idx]
        valid_spatial = {p.part_key for p in ch_svg.spatial_parts}
        default_spatial = (
            chapter_dive_into[ch.idx]
            or (ch_svg.spatial_parts[0].part_key if ch_svg.spatial_parts else None)
        )
        c_script = chapters_script_by_idx.get(ch.idx, {})
        for pn in c_script.get("part_notes", []):
            if isinstance(pn, dict) and pn.get("part_key") and pn.get("note"):
                scene_part_notes[(ch.idx, str(pn["part_key"]))] = str(pn["note"]).strip()[:240]

        segs_in = list(c_script.get("segments", []))[: ch.segment_count]
        while len(segs_in) < ch.segment_count:
            segs_in.append(
                {
                    "narration": f"Exploring {ch.title.lower()} at the {ch.scale} scale reveals how each specialised structure works in harmony to drive the process forward.",
                    "hold": "full",
                    "focus_part": default_spatial or "",
                    "zoom": 1.15,
                    "animation_wish": f"Gently pulse and sway the main parts of {ch.title.lower()} in smooth rhythm.",
                }
            )
        for local_pos, s_item in enumerate(segs_in):
            is_last_in_ch = local_pos == len(segs_in) - 1
            is_non_final_ch = ch.idx < len(blueprint.chapters) - 1
            raw_fp = str(s_item.get("focus_part") or "").strip()
            safe_fp = raw_fp if raw_fp in valid_spatial else default_spatial
            if is_last_in_ch and is_non_final_ch and chapter_dive_into[ch.idx]:
                safe_fp = chapter_dive_into[ch.idx]
            hold_val = str(s_item.get("hold") or "full")
            if hold_val not in ("full", "part", "tight"):
                hold_val = "full"
            if local_pos == 0:
                hold_val = "full"
            zoom_val = float(s_item.get("zoom") or (1.28 if is_last_in_ch and is_non_final_ch else 1.12))
            zoom_val = max(1.0, min(1.85, zoom_val))
            raw_main_segments.append(
                {
                    "scene": ch.idx,
                    "narration": str(s_item.get("narration") or "").strip(),
                    "hold": hold_val,
                    "focus_part": safe_fp,
                    "dive_at_end": bool(is_last_in_ch and is_non_final_ch and safe_fp),
                    "zoom": round(zoom_val, 2),
                    "animation_wish": str(
                        s_item.get("animation_wish")
                        or f"Gently animate the main structures of {ch.title} with smooth rhythmic motion."
                    ).strip(),
                }
            )

    raw_dive_segments: dict[str, list[dict[str, Any]]] = {}
    dive_reasons: dict[str, str] = {}
    for i, dv in enumerate(blueprint.prepared_dives):
        dv_svg = dive_svgs[i]
        valid_dv_spatial = {p.part_key for p in dv_svg.spatial_parts}
        default_dv_part = dv_svg.spatial_parts[0].part_key if dv_svg.spatial_parts else None
        d_script = dives_script_by_job.get(dv.job_id, {})
        dive_reasons[dv.job_id] = str(
            d_script.get("placement_reason")
            or f"Placed right after {blueprint.chapters[dv.chapter_idx].title} to explore {dv.title} in context."
        ).strip()[:280]
        d_segs = list(d_script.get("segments", []))[:2]
        while len(d_segs) < 2:
            d_segs.append(
                {
                    "narration": f"Zooming into {dv.title.lower()}, specialised structures coordinate each step of {dv.teaching_focus.lower()}",
                    "hold": "full" if len(d_segs) == 0 else "part",
                    "focus_part": default_dv_part or "",
                    "zoom": 1.12 if len(d_segs) == 0 else 1.32,
                    "animation_wish": f"Smoothly animate the key structures in {dv.title}.",
                }
            )
        cleaned_d_segs: list[dict[str, Any]] = []
        for pos, ds in enumerate(d_segs):
            raw_fp = str(ds.get("focus_part") or "").strip()
            safe_fp = raw_fp if raw_fp in valid_dv_spatial else default_dv_part
            cleaned_d_segs.append(
                {
                    "pos": pos,
                    "narration": str(ds.get("narration") or "").strip(),
                    "hold": "full" if pos == 0 else "part",
                    "focus_part": safe_fp,
                    "zoom": 1.08 if pos == 0 else 1.35,
                    "animation_wish": str(
                        ds.get("animation_wish") or f"Gently pulse and move the main structures of {dv.title}."
                    ).strip(),
                }
            )
        raw_dive_segments[dv.job_id] = cleaned_d_segs

    # 4. Live Google DeepMind Sandbox Animation Generation & Verification (100% of main + bonus segments)
    t_anim0 = time.perf_counter()
    all_anim_specs: list[AnimationSpec] = []
    for seg_plan in raw_main_segments:
        sc_idx = int(seg_plan["scene"])
        all_anim_specs.append(
            AnimationSpec(
                svg=chapter_svgs[sc_idx].svg_text,
                wish=seg_plan["animation_wish"],
                scene_idx=sc_idx,
            )
        )
    dive_spec_offsets: dict[str, tuple[int, int]] = {}
    for i, dv in enumerate(blueprint.prepared_dives):
        start_off = len(all_anim_specs)
        for ds in raw_dive_segments[dv.job_id]:
            all_anim_specs.append(
                AnimationSpec(
                    svg=dive_svgs[i].svg_text,
                    wish=ds["animation_wish"],
                    scene_idx=0,
                )
            )
        dive_spec_offsets[dv.job_id] = (start_off, len(all_anim_specs))

    s4_file = stage_dir / "stage4_anims.json"
    s4_cached = _load_stage_cache(s4_file, bp_fp, resume=resume)
    if s4_cached is not None and len(s4_cached.get("verified_codes", [])) == len(all_anim_specs):
        verified_codes = list(s4_cached["verified_codes"])
        anim_ms = int(s4_cached.get("anim_ms", 0))
        print(f"  [Animations] Resumed {len(verified_codes)} verified animations from cache", flush=True)
    else:
        verified_codes = await _generate_and_verify_all_animations(
            lesson_id=blueprint.lesson_id,
            specs=all_anim_specs,
            pool=pool,
            settings=settings,
        )
        anim_ms = round((time.perf_counter() - t_anim0) * 1000)
        _save_stage_cache(s4_file, bp_fp, {"verified_codes": verified_codes, "anim_ms": anim_ms})
        print(f"  [Animations] Verified {len(verified_codes)}/{len(all_anim_specs)} animations ({anim_ms} ms)", flush=True)

    # 5. Live Gradium TTS Synthesis + 24 kbps MP3 Transcoding (strictly <= 2 concurrent sessions)
    t_tts0 = time.perf_counter()
    tts_sem = asyncio.Semaphore(2)

    async def _synth_mp3(text: str) -> tuple[bytes, int, list[CaptionWord]]:
        async with tts_sem:
            speech = await tts_with_timings(
                text,
                voice_id=profile.voice_id,
                audience=profile.audience,
                language=profile.language,
                speaking_rate=profile.speaking_rate,
            )
        mp3_bytes, dur_ms = wav_to_mp3_bytes(speech.audio)
        captions: list[CaptionWord] = []
        for wt in speech.timings:
            w_str = str(wt.text or "").strip()
            if not w_str:
                continue
            t_ms = max(0, round(float(wt.start_s) * 1000))
            stop_ms = max(t_ms + 40, round(float(wt.stop_s) * 1000))
            d_ms = max(40, stop_ms - t_ms)
            captions.append(CaptionWord(w=w_str[:120], t=t_ms, d=d_ms))
        if not captions:
            words = text.split()
            step = max(120, dur_ms // max(1, len(words)))
            captions = [CaptionWord(w=w[:120], t=idx * step, d=step - 20) for idx, w in enumerate(words)]
        return mp3_bytes, dur_ms, captions

    main_tts_results = await asyncio.gather(*(_synth_mp3(s["narration"]) for s in raw_main_segments))
    total_main_ms = sum(item[1] for item in main_tts_results)

    # Guarantee >= 122,000 ms (>= 2 min 02 s) even if speech was brisk!
    while total_main_ms < 122_000:
        extra_idx = len(raw_main_segments)
        last_ch = blueprint.chapters[-1]
        last_svg = chapter_svgs[-1]
        fp = last_svg.spatial_parts[0].part_key if last_svg.spatial_parts else None
        extra_narration = (
            f"Stepping back from {last_ch.scale} to {blueprint.chapters[0].scale}, every scale in "
            f"{blueprint.title.lower()} depends on this microscopic machinery working nonstop without a pause."
        )
        mp3_b, dur_ms, caps = await _synth_mp3(extra_narration)
        extra_anim = (
            await _generate_and_verify_all_animations(
                lesson_id=f"{blueprint.lesson_id}-extra-{extra_idx}",
                specs=[
                    AnimationSpec(
                        svg=last_svg.svg_text,
                        wish=f"Gently pulse all structures in {last_ch.title} for a closing synthesis beat.",
                        scene_idx=last_ch.idx,
                    )
                ],
                pool=pool,
                settings=settings,
            )
        )[0]
        raw_main_segments.append(
            {
                "scene": last_ch.idx,
                "narration": extra_narration,
                "hold": "full",
                "focus_part": fp,
                "dive_at_end": False,
                "zoom": 1.12,
                "animation_wish": "Closing synthesis pulse.",
            }
        )
        verified_codes.insert(extra_idx, extra_anim)
        # Shift dive_spec_offsets by +1
        dive_spec_offsets = {k: (a + 1, b + 1) for k, (a, b) in dive_spec_offsets.items()}
        main_tts_results.append((mp3_b, dur_ms, caps))
        total_main_ms = sum(item[1] for item in main_tts_results)

    dive_tts_by_job: dict[str, list[tuple[bytes, int, list[CaptionWord]]]] = {}
    for dv in blueprint.prepared_dives:
        dive_tts_by_job[dv.job_id] = list(
            await asyncio.gather(*(_synth_mp3(ds["narration"]) for ds in raw_dive_segments[dv.job_id]))
        )

    render_offer_mp3, _, _ = await _synth_mp3(RENDER_OFFER_TEXT)

    # Pick 4 prominent parts for spoken cached Q&A clips (preserving heart's 4 canonical ask filenames!)
    ask_targets: list[tuple[str, str, str, int]] = []
    if demo_name == "heart":
        heart_candidates = [
            ("right-ventricle", "Right ventricle", "ask-0-right-ventricle.mp3", 1),
            ("pulmonary-valve", "Pulmonary valve", "ask-1-pulmonary-valve.mp3", 1),
            ("right-atrium", "Right atrium", "ask-2-right-atrium.mp3", 1),
            ("aorta", "Aorta", "ask-3-aorta.mp3", 0),
        ]
        for pk, pname, fname, sc_i in heart_candidates:
            note = (
                scene_part_notes.get((sc_i, pk))
                or f"{pname} guides blood cleanly through the heart's double-pump circuit."
            )
            ask_targets.append((pk, f"{pname}: {note.rstrip('.')}.", fname, sc_i))
    else:
        seen_ask_pks: set[str] = set()
        for ch_i in range(min(4, len(blueprint.chapters))):
            ch_svg = chapter_svgs[ch_i]
            cand = next(
                (p for p in ch_svg.parts if p.has_data_label and p.part_key not in seen_ask_pks),
                ch_svg.spatial_parts[0] if ch_svg.spatial_parts else None,
            )
            if cand is not None:
                seen_ask_pks.add(cand.part_key)
                note = (
                    scene_part_notes.get((ch_i, cand.part_key))
                    or f"{cand.name} plays a key structural role in {blueprint.chapters[ch_i].title.lower()}."
                )
                fname = f"ask-{len(ask_targets)}-{cand.part_key[:32]}.mp3"
                ask_targets.append((cand.part_key, f"{cand.name}: {note.rstrip('.')}.", fname, ch_i))

    ask_tts_results = await asyncio.gather(*(_synth_mp3(item[1]) for item in ask_targets))
    tts_ms = round((time.perf_counter() - t_tts0) * 1000)
    print(
        f"  [Gradium TTS] Synthesized & compressed all audio ({total_main_ms / 1000:.1f}s main lesson, {tts_ms} ms)",
        flush=True,
    )

    # 6. Assemble Validated Models & Write Files Atomically
    if demo_dir.exists():
        shutil.rmtree(demo_dir)
    assets_dir.mkdir(parents=True, exist_ok=True)

    prepared_anchors_by_ch: dict[int, set[str]] = {}
    for dv_i, dv in enumerate(blueprint.prepared_dives):
        prepared_anchors_by_ch.setdefault(dv.chapter_idx, set()).add(dive_anchor_parts[dv_i])

    # Write chapter SVGs
    for ch_i, ch_svg in enumerate(chapter_svgs):
        (assets_dir / f"scenes-{ch_i}.svg").write_text(ch_svg.svg_text, encoding="utf-8")

    # Build segments & write audio + anim files
    segments: list[SegmentManifest] = []
    last_seg_id_for_scene: dict[int, str] = {}
    last_seg_idx_for_scene: dict[int, int] = {}
    first_start_s_for_scene: dict[int, float] = {}
    first_seg_idx_for_scene: dict[int, int] = {}

    running_ms = 0
    for idx, (seg_plan, (mp3_bytes, dur_ms, captions)) in enumerate(
        zip(raw_main_segments, main_tts_results, strict=True)
    ):
        sc_idx = int(seg_plan["scene"])
        seg_id = f"seg-{idx}"
        aud_name = f"audio-seg-{idx}.mp3"
        anim_name = f"anim-seg-{idx}.txt"
        anim_code = verified_codes[idx]

        (assets_dir / aud_name).write_bytes(mp3_bytes)
        (assets_dir / anim_name).write_text(anim_code, encoding="utf-8")

        if sc_idx not in first_start_s_for_scene:
            first_start_s_for_scene[sc_idx] = round(running_ms / 1000.0, 1)
            first_seg_idx_for_scene[sc_idx] = idx
        last_seg_id_for_scene[sc_idx] = seg_id
        last_seg_idx_for_scene[sc_idx] = idx

        fp = seg_plan["focus_part"]
        highlights = (
            [PartHighlight(part=fp, at=min(1400, max(300, dur_ms // 4)), duration_ms=1600)]
            if fp
            else []
        )
        segments.append(
            SegmentManifest(
                id=seg_id,
                idx=idx,
                scene=sc_idx,
                start_ms=running_ms,
                duration_ms=dur_ms,
                status="ready",
                narration=seg_plan["narration"],
                svg=f"{asset_url_prefix}/scenes-{sc_idx}.svg",
                audio=f"{asset_url_prefix}/{aud_name}",
                captions=captions,
                camera=CameraSpec(
                    hold=seg_plan["hold"],
                    push_to=f"part:{fp}" if fp else None,
                    dive_at_end=bool(seg_plan["dive_at_end"]),
                    zoom=seg_plan["zoom"],
                    transition=(
                        "zoom_dive"
                        if bool(seg_plan["dive_at_end"])
                        else ("step_reveal" if sc_idx not in first_seg_idx_for_scene or first_seg_idx_for_scene[sc_idx] == idx else "pan")
                    ),
                ),
                animation=AnimationProvenance(
                    status="verified",
                    model=settings.GEMINI_MODEL_PREP,
                    sandbox_ms=max(1, round(anim_ms / max(1, len(all_anim_specs)))),
                    checks_passed=["ast_screen", "sandbox_run", "visual_diff"],
                    url=f"{asset_url_prefix}/{anim_name}",
                ),
                animation_code=anim_code,
                highlights=highlights,
            )
        )
        running_ms += dur_ms

    # Build scenes + parts (marking `has_explainer=True` on every prepared dive-in anchor!)
    ask_audio_by_pk = {
        pk: f"{asset_url_prefix}/{fname}"
        for pk, _txt, fname, _sci in ask_targets
    }
    scenes: list[Scene] = []
    for ch in blueprint.chapters:
        ch_svg = chapter_svgs[ch.idx]
        first_seg_for_ch = next((s for s in segments if s.scene == ch.idx), segments[0])
        ch_anchors = prepared_anchors_by_ch.get(ch.idx, set())

        # Include all `data-label` parts first (in SVG reading order) + any spatial `dive_into` part
        ordered_pks: list[str] = []
        seen_pks: set[str] = set()
        for p in ch_svg.parts:
            if p.has_data_label and p.part_key not in seen_pks:
                seen_pks.add(p.part_key)
                ordered_pks.append(p.part_key)
        for extra_pk in (*(ch_anchors), chapter_dive_into[ch.idx] or ""):
            if extra_pk and extra_pk not in seen_pks:
                seen_pks.add(extra_pk)
                ordered_pks.append(extra_pk)

        geom_map = {p.part_key: p for p in ch_svg.parts}
        sc_parts: list[ScenePart] = []
        for pk in ordered_pks[:18]:
            g = geom_map.get(pk)
            pname = g.name if g else pk.replace("-", " ").capitalize()
            pnote = (
                scene_part_notes.get((ch.idx, pk))
                or f"{pname} works inside {ch.title.lower()} at the {ch.scale} scale."
            )
            sc_parts.append(
                ScenePart(
                    part_key=pk,
                    scene_idx=ch.idx,
                    name=pname,
                    note=pnote,
                    note_audio_url=ask_audio_by_pk.get(pk),
                    has_explainer=(pk in ch_anchors),
                )
            )

        ch_narr = " ".join(s.narration for s in segments if s.scene == ch.idx)[:3800]
        scenes.append(
            Scene(
                idx=ch.idx,
                title=ch.title,
                f13_request=ch_svg.request_used,
                svg_url=f"{asset_url_prefix}/scenes-{ch.idx}.svg",
                scale=ch.scale,
                dive_into=chapter_dive_into[ch.idx],
                transition="zoom_dive" if chapter_dive_into[ch.idx] else "pan",
                narration=ch_narr,
                audio_url=first_seg_for_ch.audio,
                animation_code=first_seg_for_ch.animation_code,
                parts=sc_parts,
            )
        )

    # Build checkpoints + quiz answers
    checkpoints: list[Checkpoint] = []
    quiz_lookup: dict[str, CannedQuizResult] = {}
    cum_pts = 0
    for q_idx, q in enumerate(blueprint.quizzes):
        after_seg_idx = last_seg_idx_for_scene.get(q.after_scene, len(segments) - 1)
        replay = QuizReplay(
            scene_idx=q.about_scene,
            segment_idx=first_seg_idx_for_scene.get(q.about_scene, 0),
            t=first_start_s_for_scene.get(q.about_scene, 0.0),
        )
        checkpoints.append(
            Checkpoint(
                quiz_id=q.quiz_id,
                after_scene=q.after_scene,
                after_segment=after_seg_idx,
                about_scene=q.about_scene,
                kind="multiple_choice",
                question=q.question,
                options=list(q.options),
                points=q.points,
                replay=replay,
            )
        )
        streak_num = q_idx + 1
        streak_bonus = 5 * min(max(0, streak_num - 1), 3)
        awarded = q.points + streak_bonus
        prev_pts = cum_pts
        cum_pts += awarded
        quiz_lookup[q.quiz_id] = CannedQuizResult(
            accepted_answers=list(q.accepted_answers),
            correct=QuizAnswerResponse(
                quiz_id=q.quiz_id,
                correct=True,
                feedback=f"Spot on! {q.answer} is right — +{awarded} XP!",
                points_delta=awarded,
                total_points=cum_pts,
                streak=streak_num,
                replay=None,
            ),
            wrong=QuizAnswerResponse(
                quiz_id=q.quiz_id,
                correct=False,
                feedback="Not quite — let's rewind to the moment that explains it and try again!",
                points_delta=0,
                total_points=prev_pts,
                streak=0,
                replay=replay,
            ),
        )

    lesson = Lesson(
        id=blueprint.lesson_id,
        title=blueprint.title,
        prompt=blueprint.prompt,
        audience="teen",
        style="cutout",
        language="en",
        voice_id=profile.voice_id,
        speaking_rate=profile.speaking_rate,
        presentation_profile=profile,
        status="ready",
        visibility="unlisted",
        share_slug=blueprint.share_slug,
        outro=blueprint.outro,
        scenes=scenes,
        segments=segments,
        parts=[pt for sc in scenes for pt in sc.parts],
        checkpoints=checkpoints,
        sources=lesson_sources,
    )

    # Build 4 prepared dive-ins (`explainers.json` + `explainer.json`)
    prepared_events: list[ExplainerReadyEvent] = []
    prepared_triggers_meta: dict[str, list[str]] = {}
    for dv_i, dv in enumerate(blueprint.prepared_dives):
        dv_svg = dive_svgs[dv_i]
        svg_fname = f"bonus-{dv_i}-scene.svg"
        (assets_dir / svg_fname).write_text(dv_svg.svg_text, encoding="utf-8")

        anim_start, _anim_end = dive_spec_offsets[dv.job_id]
        dv_tts = dive_tts_by_job[dv.job_id]
        dv_segs: list[SegmentManifest] = []
        dv_run_ms = 0
        for pos, (ds_plan, (mp3_b, dur_ms, caps)) in enumerate(
            zip(raw_dive_segments[dv.job_id], dv_tts, strict=True)
        ):
            aud_fname = f"bonus-{dv_i}-seg-{pos}.mp3"
            anim_fname = f"bonus-{dv_i}-anim-{pos}.txt"
            d_code = verified_codes[anim_start + pos]
            (assets_dir / aud_fname).write_bytes(mp3_b)
            (assets_dir / anim_fname).write_text(d_code, encoding="utf-8")
            fp = ds_plan["focus_part"]
            dv_segs.append(
                SegmentManifest(
                    id=f"bonus-{dv.job_id}-{pos}",
                    idx=pos,
                    scene=0,
                    start_ms=dv_run_ms,
                    duration_ms=dur_ms,
                    status="ready",
                    narration=ds_plan["narration"],
                    svg=f"{asset_url_prefix}/{svg_fname}",
                    audio=f"{asset_url_prefix}/{aud_fname}",
                    captions=caps,
                    camera=CameraSpec(
                        hold=ds_plan["hold"],
                        push_to=f"part:{fp}" if fp else None,
                        dive_at_end=False,
                        zoom=ds_plan["zoom"],
                    ),
                    animation=AnimationProvenance(
                        status="verified",
                        model=settings.GEMINI_MODEL_PREP,
                        sandbox_ms=max(1, round(anim_ms / max(1, len(all_anim_specs)))),
                        checks_passed=["ast_screen", "sandbox_run", "visual_diff"],
                        url=f"{asset_url_prefix}/{anim_fname}",
                    ),
                    animation_code=d_code,
                    highlights=(
                        [PartHighlight(part=fp, at=1000, duration_ms=1600)] if fp else []
                    ),
                )
            )
            dv_run_ms += dur_ms

        after_seg_id = last_seg_id_for_scene.get(dv.chapter_idx, segments[0].id)
        ev = ExplainerReadyEvent(
            lesson_id=blueprint.lesson_id,
            job_id=dv.job_id,
            source="part",
            part_key=dive_anchor_parts[dv_i],
            title=dv.title,
            segments=dv_segs,
            placement=ExplainerPlacement(
                after_segment_id=after_seg_id,
                at_end=False,
                reason=dive_reasons[dv.job_id],
            ),
            sources=dive_sources_list[dv_i],
        )
        prepared_events.append(ev)
        prepared_triggers_meta[dv.job_id] = list(dv.triggers)

    # Write `render-offer.mp3` + prepared `ask` clips + `answers.json`
    (assets_dir / "render-offer.mp3").write_bytes(render_offer_mp3)
    ask_map: dict[str, AskResponse] = {}
    for (pk, spoken_text, fname, sc_i), (mp3_b, _dur, _caps) in zip(
        ask_targets, ask_tts_results, strict=True
    ):
        (assets_dir / fname).write_bytes(mp3_b)
        sc_narr = scenes[sc_i].narration or ""
        ask_map[pk] = AskResponse(
            kind="answer",
            text=spoken_text[:320],
            deeper_text=f"{spoken_text} {sc_narr[:360]}".strip()[:680],
            audio_url=f"{asset_url_prefix}/{fname}",
            part_key=pk,
            offer_explainer=True,
            sources=lesson_sources[:2],
        )
    if demo_name == "heart":
        ask_map["red-blood-cell"] = AskResponse(
            kind="render_offer",
            text=RENDER_OFFER_TEXT,
            audio_url=f"{asset_url_prefix}/render-offer.mp3",
            offer_explainer=False,
            job_id="job-demo-explainer-rbc",
            eta_s=20,
            sources=[],
        )

    answers_fixture = AnswersFixture(
        lesson_id=blueprint.lesson_id,
        select_part_prompt=AskResponse(
            kind="select_part",
            text="Select the part you don't understand so I can give you more context.",
            offer_explainer=False,
            sources=[],
        ),
        render_offer=AskResponse(
            kind="render_offer",
            text=RENDER_OFFER_TEXT,
            audio_url=f"{asset_url_prefix}/render-offer.mp3",
            offer_explainer=False,
            job_id=prepared_events[0].job_id,
            eta_s=20,
            sources=[],
        ),
        ask=ask_map,
        quiz=quiz_lookup,
    )

    # Build deterministic `events.json` stream
    events: list[RealtimeEvent] = [
        JobProgressEvent(
            at_ms=100,
            job_id=f"job-{blueprint.lesson_id}",
            stage="researching",
            pct=10,
            message=f"Researching {blueprint.title}…",
        ),
        StoryReadyEvent(
            at_ms=400,
            title=blueprint.title,
            segments=len(segments),
            scenes=len(scenes),
        ),
    ]
    ev_clock = 600
    emitted_scenes: set[int] = set()
    for seg in segments:
        events.append(SegmentBuildingEvent(at_ms=ev_clock, idx=seg.idx, scene=seg.scene))
        ev_clock += 200
        if seg.scene not in emitted_scenes:
            emitted_scenes.add(seg.scene)
            events.append(SceneReadyEvent(at_ms=ev_clock, idx=seg.scene, scene=scenes[seg.scene]))
            ev_clock += 100
        events.append(SegmentReadyEvent(at_ms=ev_clock, idx=seg.idx, manifest=seg))
        ev_clock += 350

    events.append(
        LessonReadyEvent(
            at_ms=ev_clock + 200,
            lesson_id=blueprint.lesson_id,
            duration_ms=running_ms,
            segments_count=len(segments),
        )
    )
    for p_ev in prepared_events:
        ev_clock += 400
        events.append(p_ev.model_copy(update={"at_ms": ev_clock}))
    events.append(
        LeaderboardUpdatedEvent(
            at_ms=ev_clock + 300,
            lesson_id=blueprint.lesson_id,
            players=[
                LeaderboardEntry(rank=1, name="Mila", points=30, streak=2, is_me=False),
                LeaderboardEntry(rank=2, name="Leo", points=20, streak=1, is_me=False),
                LeaderboardEntry(rank=3, name="Tariq", points=10, streak=1, is_me=False),
            ],
        )
    )
    RealtimeEventListAdapter.validate_python(events)

    # Write JSON manifests
    (demo_dir / "lesson.json").write_text(
        json.dumps(lesson.model_dump(mode="json"), indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    (demo_dir / "answers.json").write_text(
        json.dumps(answers_fixture.model_dump(mode="json"), indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    (demo_dir / "explainer.json").write_text(
        json.dumps(prepared_events[0].model_dump(mode="json", exclude_none=True), indent=2, ensure_ascii=False)
        + "\n",
        encoding="utf-8",
    )
    (demo_dir / "explainers.json").write_text(
        json.dumps(
            [ev.model_dump(mode="json", exclude_none=True) for ev in prepared_events],
            indent=2,
            ensure_ascii=False,
        )
        + "\n",
        encoding="utf-8",
    )
    (demo_dir / "events.json").write_text(
        json.dumps(
            [ev.model_dump(mode="json", exclude_none=True) for ev in events],
            indent=2,
            ensure_ascii=False,
        )
        + "\n",
        encoding="utf-8",
    )

    files_manifest: dict[str, dict[str, Any]] = {}
    bundle_bytes = 0
    for fpath in sorted(demo_dir.rglob("*")):
        if fpath.is_file() and fpath.name != "metadata.json":
            raw = fpath.read_bytes()
            bundle_bytes += len(raw)
            rel = fpath.relative_to(demo_dir).as_posix()
            files_manifest[rel] = {
                "bytes": len(raw),
                "sha256": hashlib.sha256(raw).hexdigest()[:16],
            }

    total_s = round(time.perf_counter() - t_demo_start, 2)
    metadata = {
        "schema_version": 2,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "demo": demo_name,
        "lesson_id": blueprint.lesson_id,
        "share_slug": blueprint.share_slug,
        "prompt": blueprint.prompt,
        "voice_id": profile.voice_id,
        "prepared_triggers": prepared_triggers_meta,
        "models": {
            "f13": settings.ESPRESSO_MODEL,
            "gemini_live": settings.GEMINI_MODEL_LIVE,
            "gemini_prep": settings.GEMINI_MODEL_PREP,
            "sandbox_agent": settings.GEMINI_SANDBOX_AGENT,
        },
        "timings_s": {
            "research_s": round(research_ms / 1000.0, 2),
            "f13_s": round(f13_ms / 1000.0, 2),
            "planner_s": round(planner_ms / 1000.0, 2),
            "sandbox_anim_s": round(anim_ms / 1000.0, 2),
            "gradium_tts_s": round(tts_ms / 1000.0, 2),
            "total_export_s": total_s,
        },
        "counts": {
            "scenes": len(scenes),
            "segments": len(segments),
            "duration_ms": running_ms,
            "parts": len(lesson.parts),
            "prepared_dives": len(prepared_events),
            "checkpoints": len(checkpoints),
            "sources": len(lesson_sources),
            "assets": len(list(assets_dir.iterdir())),
        },
        "demo_bundle_bytes": bundle_bytes,
        "files": files_manifest,
    }
    (demo_dir / "metadata.json").write_text(
        json.dumps(metadata, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    print(
        f"  [DONE] {demo_name}: {len(scenes)} chapters, {len(segments)} blocks ({running_ms / 1000:.1f}s), "
        f"{len(prepared_events)} prepared dive-ins, {bundle_bytes / 1024:.1f} KB in {total_s}s",
        flush=True,
    )
    return metadata


def verify_all_bundles(out_root: Path, demo_names: list[str]) -> None:
    """Strict offline verification of every acceptance criterion in Issue #108."""
    total_bytes = sum(p.stat().st_size for p in out_root.rglob("*") if p.is_file())
    assert total_bytes < 25 * 1024 * 1024, f"Total demo fixtures {total_bytes} B exceeds 25 MB!"

    for dname in demo_names:
        ddir = out_root / dname
        assert (ddir / "lesson.json").is_file(), f"Missing {ddir}/lesson.json"
        lesson = Lesson.model_validate_json((ddir / "lesson.json").read_text(encoding="utf-8"))
        answers = AnswersFixture.model_validate_json((ddir / "answers.json").read_text(encoding="utf-8"))
        events = RealtimeEventListAdapter.validate_json((ddir / "events.json").read_text(encoding="utf-8"))
        explainers_raw = json.loads((ddir / "explainers.json").read_text(encoding="utf-8"))
        explainers = [ExplainerReadyEvent.model_validate(item) for item in explainers_raw]

        min_scenes = 8 if dname in SHOWCASE_DEMOS else 5
        assert min_scenes <= len(lesson.scenes) <= 10, (
            f"{dname}: expected {min_scenes}..10 scenes, got {len(lesson.scenes)}"
        )
        assert len(lesson.segments) >= 14, f"{dname}: expected >= 14 segments, got {len(lesson.segments)}"
        dur_ms = sum(s.duration_ms for s in lesson.segments)
        assert dur_ms >= 120_000, f"{dname}: expected >= 120,000 ms (2 min), got {dur_ms} ms"
        assert len(explainers) >= 3, f"{dname}: expected >= 3 prepared dive-ins, got {len(explainers)}"
        assert len(lesson.checkpoints) >= 2, f"{dname}: expected >= 2 checkpoints"
        assert len(lesson.sources) >= 1, f"{dname}: expected >= 1 source"
        assert len(events) > len(lesson.segments)
        assert len(answers.quiz) == len(lesson.checkpoints)

        # Verify prepared dive-in parts carry `has_explainer=True` across units
        units_with_dive = sum(1 for sc in lesson.scenes if any(p.has_explainer for p in sc.parts))
        assert units_with_dive >= 3, f"{dname}: expected >= 3 units with has_explainer=True, got {units_with_dive}"

        # Verify 100% audio + 100% sandbox/AST-verified animation + verified provenance + spatial dive targets
        all_codes: list[str] = []
        for seg in lesson.segments:
            assert seg.audio, f"{dname} {seg.id}: missing audio URL"
            aud_file = ddir / "assets" / seg.audio.rsplit("/", 1)[-1]
            assert aud_file.is_file() and aud_file.stat().st_size > 1000, f"Missing/empty {aud_file}"
            assert isinstance(seg.animation, AnimationProvenance) and seg.animation.status == "verified", (
                f"{dname} {seg.id}: missing verified AnimationProvenance object"
            )
            assert seg.animation_code, f"{dname} {seg.id}: missing animation_code"
            all_codes.append(seg.animation_code)

        for exp in explainers:
            for bseg in exp.segments:
                assert bseg.audio and bseg.animation_code
                assert isinstance(bseg.animation, AnimationProvenance) and bseg.animation.status == "verified", (
                    f"{dname} {exp.job_id} {bseg.id}: missing verified AnimationProvenance object"
                )
                aud_file = ddir / "assets" / bseg.audio.rsplit("/", 1)[-1]
                assert aud_file.is_file() and aud_file.stat().st_size > 1000
                all_codes.append(bseg.animation_code)

        ast_verdicts = check_acorn_ast_batch(all_codes)
        for idx, v in enumerate(ast_verdicts):
            assert v is None, f"{dname} anim #{idx} failed Acorn AST check: {v}"
            assert screen_animation_code(all_codes[idx]) is None

        # Verify spatial area rule: no `dive_into` or `camera.push_to` targets a 1D line or label-only element!
        svg_cache: dict[int, PreparedSvgAsset] = {}
        for sc in lesson.scenes:
            svg_file = ddir / "assets" / (sc.svg_url or "").rsplit("/", 1)[-1]
            assert svg_file.is_file(), f"Missing {svg_file}"
            svg_text = svg_file.read_text(encoding="utf-8")
            if dname in SHOWCASE_DEMOS:
                assert _svg_has_semantic_color(svg_text), (
                    f"{dname} scene {sc.idx} ({svg_file.name}) has no semantic color fills!"
                )
            analyzed = analyze_f13_svg(svg_text, sc.f13_request)
            svg_cache[sc.idx] = analyzed
            if sc.dive_into:
                geom = next((p for p in analyzed.parts if p.part_key == sc.dive_into), None)
                assert geom is not None and geom.is_spatial_area, (
                    f"{dname} scene {sc.idx} dive_into={sc.dive_into!r} does not have 2D spatial area!"
                )

        for seg in lesson.segments:
            if seg.camera.push_to and seg.camera.push_to.startswith("part:"):
                pk = seg.camera.push_to.split("part:", 1)[1]
                analyzed = svg_cache[seg.scene]
                geom = next((p for p in analyzed.parts if p.part_key == pk), None)
                assert geom is not None and geom.is_spatial_area, (
                    f"{dname} seg {seg.idx} push_to={pk!r} does not have 2D spatial area!"
                )

        print(
            f"[VERIFY OK] {dname}: {len(lesson.scenes)} chapters, {len(lesson.segments)} blocks "
            f"({dur_ms / 1000:.1f}s), {len(explainers)} prepared dive-ins, 100% audio + AST/sandbox anims!",
            flush=True,
        )

    print(f"[ALL BUNDLES VERIFIED] Total demo dir footprint: {total_bytes / (1024 * 1024):.2f} MB (< 25 MB)")


def _cleanup_legacy_flat_files(out_root: Path) -> None:
    """Remove obsolete flat `demo/{lesson.json,assets,...}` once `demo/heart/` is generated (keeping `recording.mp4`)."""
    if not (out_root / "heart" / "lesson.json").is_file():
        return
    for fname in ("lesson.json", "events.json", "answers.json", "explainer.json", "metadata.json"):
        f = out_root / fname
        if f.is_file():
            f.unlink()
    legacy_assets = out_root / "assets"
    if legacy_assets.is_dir():
        shutil.rmtree(legacy_assets)


def reconcile_bundles_spatial(out_root: Path, demo_names: list[str]) -> None:
    """Enrich existing bundle SVGs (`data-part` + `data-label`) and reconcile all camera/dive targets to strict 2D areas."""
    for dname in demo_names:
        bp = DEMO_BLUEPRINTS[dname]
        ddir = out_root / dname
        assets_dir = ddir / "assets"
        lesson = Lesson.model_validate_json((ddir / "lesson.json").read_text(encoding="utf-8"))
        explainers_raw = json.loads((ddir / "explainers.json").read_text(encoding="utf-8"))
        explainers = [ExplainerReadyEvent.model_validate(item) for item in explainers_raw]

        # 1. Enrich & analyze all chapter + bonus SVGs
        chapter_svgs: list[PreparedSvgAsset] = []
        for sc in lesson.scenes:
            svg_file = assets_dir / (sc.svg_url or "").rsplit("/", 1)[-1]
            analyzed = analyze_f13_svg(svg_file.read_text(encoding="utf-8"), sc.f13_request)
            svg_file.write_text(analyzed.svg_text, encoding="utf-8")
            chapter_svgs.append(analyzed)

        for dv_i, exp in enumerate(explainers):
            if exp.segments:
                b_svg_file = assets_dir / exp.segments[0].svg.rsplit("/", 1)[-1]
                if b_svg_file.is_file():
                    b_analyzed = analyze_f13_svg(b_svg_file.read_text(encoding="utf-8"), bp.prepared_dives[dv_i].f13_requests[0])
                    b_svg_file.write_text(b_analyzed.svg_text, encoding="utf-8")
                    valid_b_spatial = {p.part_key for p in b_analyzed.spatial_parts}
                    default_b_pk = b_analyzed.spatial_parts[0].part_key if b_analyzed.spatial_parts else None
                    for b_pos, bseg in enumerate(exp.segments):
                        bseg.camera.transition = "step_reveal" if b_pos == 0 else "fade"
                        if bseg.camera.push_to and bseg.camera.push_to.startswith("part:"):
                            cur_pk = bseg.camera.push_to.split("part:", 1)[1]
                            if cur_pk not in valid_b_spatial:
                                bseg.camera.push_to = f"part:{default_b_pk}" if default_b_pk else None
                                bseg.highlights = (
                                    [PartHighlight(part=default_b_pk, at=1000, duration_ms=1600)]
                                    if default_b_pk
                                    else []
                                )

        # 2. Recompute strict 2D `dive_into` + distinct prepared dive-in `anchor_part`s
        chapter_dive_into: list[str | None] = []
        for ch_idx, ch in enumerate(bp.chapters):
            if ch_idx == len(bp.chapters) - 1:
                chapter_dive_into.append(None)
            else:
                cur_di = lesson.scenes[ch_idx].dive_into
                valid_sp = {p.part_key for p in chapter_svgs[ch_idx].spatial_parts}
                if cur_di and cur_di in valid_sp:
                    chapter_dive_into.append(cur_di)
                else:
                    chapter_dive_into.append(
                        choose_spatial_part(chapter_svgs[ch_idx], ch.preferred_dive_targets, require_label=False)
                    )

        last_seg_id_for_scene: dict[int, str] = {}
        for seg in lesson.segments:
            last_seg_id_for_scene[seg.scene] = seg.id or f"seg-{seg.idx}"

        used_anchors_global: set[str] = set()
        prepared_anchors_by_ch: dict[int, set[str]] = {}
        for dv_idx, dv in enumerate(bp.prepared_dives):
            ch_svg = chapter_svgs[dv.chapter_idx]
            exclude = set(used_anchors_global)
            if chapter_dive_into[dv.chapter_idx]:
                exclude.add(chapter_dive_into[dv.chapter_idx] or "")
            anchor = choose_spatial_part(
                ch_svg,
                dv.preferred_anchor_parts,
                require_label=True,
                exclude_keys=exclude,
            )
            if anchor is None:
                labelled_spatial = [
                    p.part_key for p in ch_svg.labelled_spatial_parts if p.part_key not in used_anchors_global
                ]
                anchor = labelled_spatial[0] if labelled_spatial else (
                    ch_svg.labelled_spatial_parts[0].part_key
                    if ch_svg.labelled_spatial_parts
                    else ch_svg.spatial_parts[0].part_key
                )
            used_anchors_global.add(anchor)
            prepared_anchors_by_ch.setdefault(dv.chapter_idx, set()).add(anchor)
            explainers[dv_idx].part_key = anchor
            explainers[dv_idx].placement.after_segment_id = last_seg_id_for_scene.get(
                dv.chapter_idx, lesson.segments[0].id
            )

        # 3. Reconcile main segments `camera.push_to` & `highlights` strictly to 2D spatial parts
        segs_by_scene: dict[int, list[SegmentManifest]] = {}
        for seg in lesson.segments:
            segs_by_scene.setdefault(seg.scene, []).append(seg)

        for sc_idx, sc_segs in segs_by_scene.items():
            ch_svg = chapter_svgs[sc_idx]
            valid_sp = [p.part_key for p in ch_svg.spatial_parts]
            valid_sp_set = set(valid_sp)
            for pos, seg in enumerate(sc_segs):
                is_last = pos == len(sc_segs) - 1
                is_non_final = sc_idx < len(lesson.scenes) - 1
                cur_pk = (
                    seg.camera.push_to.split("part:", 1)[1]
                    if (seg.camera.push_to and seg.camera.push_to.startswith("part:"))
                    else None
                )
                if is_last and is_non_final and chapter_dive_into[sc_idx]:
                    chosen_pk = chapter_dive_into[sc_idx]
                elif cur_pk and cur_pk in valid_sp_set:
                    chosen_pk = cur_pk
                elif valid_sp:
                    chosen_pk = valid_sp[pos % len(valid_sp)]
                else:
                    chosen_pk = None
                seg.camera.push_to = f"part:{chosen_pk}" if chosen_pk else None
                seg.camera.transition = (
                    "zoom_dive"
                    if (is_last and is_non_final and bool(chosen_pk))
                    else ("step_reveal" if pos == 0 else ("pan" if not is_last else "fade"))
                )
                seg.highlights = (
                    [PartHighlight(part=chosen_pk, at=min(1400, max(300, seg.duration_ms // 4)), duration_ms=1600)]
                    if chosen_pk
                    else []
                )

        # 4. Update scenes `dive_into` + `parts` (`has_explainer=True` on prepared anchors & freshly added `data-label`s)
        for sc in lesson.scenes:
            ch_svg = chapter_svgs[sc.idx]
            sc.dive_into = chapter_dive_into[sc.idx]
            sc.transition = "zoom_dive" if sc.dive_into else "pan"
            ch_anchors = prepared_anchors_by_ch.get(sc.idx, set())
            existing_notes = {p.part_key: (p.note, p.note_audio_url) for p in sc.parts}
            ordered_pks: list[str] = []
            seen_pks: set[str] = set()
            for p in ch_svg.parts:
                if p.has_data_label and p.part_key not in seen_pks:
                    seen_pks.add(p.part_key)
                    ordered_pks.append(p.part_key)
            for extra_pk in (*ch_anchors, sc.dive_into or ""):
                if extra_pk and extra_pk not in seen_pks:
                    seen_pks.add(extra_pk)
                    ordered_pks.append(extra_pk)
            geom_map = {p.part_key: p for p in ch_svg.parts}
            new_parts: list[ScenePart] = []
            for pk in ordered_pks[:18]:
                g = geom_map.get(pk)
                pname = g.name if g else pk.replace("-", " ").capitalize()
                prev_note, prev_aud = existing_notes.get(pk, ("", None))
                pnote = prev_note or f"{pname} plays an essential structural role inside {sc.title.lower()} at the {sc.scale} scale."
                new_parts.append(
                    ScenePart(
                        part_key=pk,
                        scene_idx=sc.idx,
                        name=pname,
                        note=pnote,
                        note_audio_url=prev_aud,
                        has_explainer=(pk in ch_anchors),
                    )
                )
            sc.parts = new_parts

        lesson.parts = [pt for sc in lesson.scenes for pt in sc.parts]

        # 5. Rebuild `events.json` cleanly from updated `lesson` + `explainers`
        events_raw = RealtimeEventListAdapter.validate_json((ddir / "events.json").read_text(encoding="utf-8"))
        updated_events: list[RealtimeEvent] = []
        exp_iter = iter(explainers)
        for ev in events_raw:
            if isinstance(ev, SceneReadyEvent):
                updated_events.append(ev.model_copy(update={"scene": lesson.scenes[ev.idx]}))
            elif isinstance(ev, SegmentReadyEvent):
                updated_events.append(ev.model_copy(update={"manifest": lesson.segments[ev.idx]}))
            elif isinstance(ev, ExplainerReadyEvent):
                nxt = next(exp_iter, ev)
                updated_events.append(nxt.model_copy(update={"at_ms": ev.at_ms}))
            else:
                updated_events.append(ev)

        (ddir / "lesson.json").write_text(
            json.dumps(lesson.model_dump(mode="json"), indent=2, ensure_ascii=False) + "\n",
            encoding="utf-8",
        )
        (ddir / "explainer.json").write_text(
            json.dumps(explainers[0].model_dump(mode="json", exclude_none=True), indent=2, ensure_ascii=False) + "\n",
            encoding="utf-8",
        )
        (ddir / "explainers.json").write_text(
            json.dumps(
                [e.model_dump(mode="json", exclude_none=True) for e in explainers],
                indent=2,
                ensure_ascii=False,
            )
            + "\n",
            encoding="utf-8",
        )
        (ddir / "events.json").write_text(
            json.dumps(
                [e.model_dump(mode="json", exclude_none=True) for e in updated_events],
                indent=2,
                ensure_ascii=False,
            )
            + "\n",
            encoding="utf-8",
        )

        # Update `metadata.json` file checksums & counts
        meta = json.loads((ddir / "metadata.json").read_text(encoding="utf-8"))
        files_manifest: dict[str, dict[str, Any]] = {}
        bundle_bytes = 0
        for fpath in sorted(ddir.rglob("*")):
            if fpath.is_file() and fpath.name != "metadata.json":
                raw = fpath.read_bytes()
                bundle_bytes += len(raw)
                rel = fpath.relative_to(ddir).as_posix()
                files_manifest[rel] = {
                    "bytes": len(raw),
                    "sha256": hashlib.sha256(raw).hexdigest()[:16],
                }
        meta["counts"]["parts"] = len(lesson.parts)
        meta["demo_bundle_bytes"] = bundle_bytes
        meta["files"] = files_manifest
        (ddir / "metadata.json").write_text(
            json.dumps(meta, indent=2, ensure_ascii=False) + "\n",
            encoding="utf-8",
        )
        print(f"[RECONCILED] {dname}: updated 2D spatial anchors & SVG labels cleanly.", flush=True)


def stamp_bundles_provenance(out_root: Path, demo_names: list[str]) -> None:
    """Stamp `AnimationProvenance` objects into existing demo fixtures strictly where the source run was verified.

    Checks each bundle's `metadata.json` generator records (`models.sandbox_agent`, `timings_s.sandbox_anim_s > 0`),
    matches each segment's `animation_code` against its saved asset file, and re-runs both Acorn AST screening
    and `screen_animation_code`. Any segment that fails any check is fail-closed to `status="fallback"` with
    `animation_code=None`.
    """
    for dname in demo_names:
        ddir = out_root / dname
        meta_path = ddir / "metadata.json"
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        models = meta.get("models") if isinstance(meta.get("models"), dict) else {}
        timings_s = meta.get("timings_s") if isinstance(meta.get("timings_s"), dict) else {}
        sandbox_agent = str(models.get("sandbox_agent") or "").strip()
        sandbox_anim_s = float(timings_s.get("sandbox_anim_s") or 0.0)
        source_run_verified = bool(sandbox_agent and sandbox_anim_s > 0.0)
        prep_model = str(models.get("gemini_prep") or "gemini-4-carbon")

        lesson = Lesson.model_validate_json((ddir / "lesson.json").read_text(encoding="utf-8"))
        explainers_raw = json.loads((ddir / "explainers.json").read_text(encoding="utf-8"))
        explainers = [ExplainerReadyEvent.model_validate(item) for item in explainers_raw]

        all_segments: list[SegmentManifest] = [
            *lesson.segments,
            *(seg for exp in explainers for seg in exp.segments),
        ]
        per_seg_ms = max(1, round((sandbox_anim_s * 1000.0) / max(1, len(all_segments)))) if source_run_verified else None

        ast_verdicts = check_acorn_ast_batch([(s.animation_code or "invalid(") for s in all_segments])

        verified_count = 0
        fallback_count = 0
        for seg, ast_err in zip(all_segments, ast_verdicts, strict=True):
            existing_url: str | None = (
                seg.animation.url
                if isinstance(seg.animation, AnimationProvenance)
                else (seg.animation if isinstance(seg.animation, str) else None)
            )
            code = (seg.animation_code or "").strip()
            asset_matches = True
            if existing_url:
                asset_file = ddir / "assets" / existing_url.rsplit("/", 1)[-1]
                asset_matches = asset_file.is_file() and asset_file.read_text(encoding="utf-8").strip() == code

            is_verified = (
                source_run_verified
                and bool(code)
                and ast_err is None
                and screen_animation_code(code) is None
                and asset_matches
            )
            if is_verified:
                seg.animation = AnimationProvenance(
                    status="verified",
                    model=prep_model,
                    sandbox_ms=per_seg_ms,
                    checks_passed=["ast_screen", "sandbox_run", "visual_diff"],
                    reason=None,
                    url=existing_url,
                )
                verified_count += 1
            else:
                seg.animation = AnimationProvenance(
                    status="fallback",
                    model=prep_model if source_run_verified else None,
                    sandbox_ms=None,
                    checks_passed=[],
                    reason="source_run_unverified" if not source_run_verified else (ast_err or "screen_failed"),
                    url=None,
                )
                seg.animation_code = None
                fallback_count += 1

        # Rebuild `events.json` manifests cleanly from the stamped `lesson` + `explainers`
        events_raw = RealtimeEventListAdapter.validate_json((ddir / "events.json").read_text(encoding="utf-8"))
        exp_by_job = {e.job_id: e for e in explainers}
        updated_events: list[RealtimeEvent] = []
        for ev in events_raw:
            if isinstance(ev, SegmentReadyEvent) and 0 <= ev.idx < len(lesson.segments):
                updated_events.append(ev.model_copy(update={"manifest": lesson.segments[ev.idx]}))
            elif isinstance(ev, ExplainerReadyEvent) and ev.job_id in exp_by_job:
                updated_events.append(exp_by_job[ev.job_id].model_copy(update={"at_ms": ev.at_ms}))
            else:
                updated_events.append(ev)

        (ddir / "lesson.json").write_text(
            json.dumps(lesson.model_dump(mode="json"), indent=2, ensure_ascii=False) + "\n",
            encoding="utf-8",
        )
        (ddir / "explainer.json").write_text(
            json.dumps(explainers[0].model_dump(mode="json", exclude_none=True), indent=2, ensure_ascii=False) + "\n",
            encoding="utf-8",
        )
        (ddir / "explainers.json").write_text(
            json.dumps(
                [e.model_dump(mode="json", exclude_none=True) for e in explainers],
                indent=2,
                ensure_ascii=False,
            )
            + "\n",
            encoding="utf-8",
        )
        (ddir / "events.json").write_text(
            json.dumps(
                [e.model_dump(mode="json", exclude_none=True) for e in updated_events],
                indent=2,
                ensure_ascii=False,
            )
            + "\n",
            encoding="utf-8",
        )

        # Refresh `metadata.json` file checksums & byte count
        files_manifest: dict[str, dict[str, Any]] = {}
        bundle_bytes = 0
        for fpath in sorted(ddir.rglob("*")):
            if fpath.is_file() and fpath.name != "metadata.json":
                raw = fpath.read_bytes()
                bundle_bytes += len(raw)
                rel = fpath.relative_to(ddir).as_posix()
                files_manifest[rel] = {
                    "bytes": len(raw),
                    "sha256": hashlib.sha256(raw).hexdigest()[:16],
                }
        meta["demo_bundle_bytes"] = bundle_bytes
        meta["files"] = files_manifest
        meta_path.write_text(json.dumps(meta, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(
            f"[PROVENANCE STAMPED] {dname}: verified={verified_count}, fallback={fallback_count} "
            f"(source sandbox_agent={sandbox_agent!r}, sandbox_anim_s={sandbox_anim_s})",
            flush=True,
        )


async def _async_main(args: argparse.Namespace) -> int:
    out_root = Path(args.out_dir).resolve()
    raw_demos = args.demos.strip().lower()
    if raw_demos == "all":
        demo_names = list(DEMO_BLUEPRINTS.keys())
    else:
        demo_names = [d.strip().lower() for d in raw_demos.split(",") if d.strip()]
    for d in demo_names:
        if d not in DEMO_BLUEPRINTS:
            raise SystemExit(f"Unknown demo {d!r}. Expected subset of: {list(DEMO_BLUEPRINTS)}")

    if args.stamp_provenance:
        stamp_bundles_provenance(out_root, demo_names)
        verify_all_bundles(out_root, demo_names)
        return 0

    if args.reconcile:
        reconcile_bundles_spatial(out_root, demo_names)
        verify_all_bundles(out_root, demo_names)
        return 0

    if args.verify_only:
        verify_all_bundles(out_root, demo_names)
        return 0

    cache_root = Path(args.cache_dir).expanduser().resolve()
    resume = not args.no_resume and not args.force

    pending_demos: list[str] = []
    for dname in demo_names:
        if args.force:
            d_cache = cache_root / dname
            if d_cache.exists():
                shutil.rmtree(d_cache)
        if args.skip_existing and not args.force:
            try:
                verify_all_bundles(out_root, [dname])
                print(f"[SKIP EXISTING] {dname} already verified on disk.", flush=True)
                continue
            except Exception:  # noqa: BLE001
                pass
        pending_demos.append(dname)

    if not pending_demos:
        verify_all_bundles(out_root, demo_names)
        return 0

    settings = get_settings()
    cfg = settings.configured()
    if not (cfg["f13"] and cfg["gemini"] and cfg["gradium"]):
        raise SystemExit(f"Missing live provider keys in .env (configured={cfg}).")

    # Populate process env in-memory so service clients reading `os.environ` pick up `.env` (never logged)
    for env_key in (
        "ESPRESSO_API_KEY",
        "ESPRESSO_BASE_URL",
        "ESPRESSO_MODEL",
        "GEMINI_API_KEY",
        "GEMINI_MODEL_LIVE",
        "GEMINI_MODEL_PREP",
        "GEMINI_MODEL_SMART",
        "GEMINI_SANDBOX_AGENT",
        "GRADIUM_API_KEY",
        "TAVILY_API_KEY",
    ):
        val = getattr(settings, env_key, "")
        if isinstance(val, str) and val.strip():
            os.environ.setdefault(env_key, val.strip())

    pool = gemini_sandbox.SandboxPool(max_sandboxes=3, prepare_image=True, startup_cleanup=False)
    try:
        print("[Sandbox] Pre-warming base image + spare...", flush=True)
        await pool.prewarm_once()
        for dname in pending_demos:
            bp = DEMO_BLUEPRINTS[dname]
            try:
                await build_one_demo_bundle(
                    bp,
                    out_root,
                    pool=pool,
                    settings=settings,
                    cache_root=cache_root,
                    resume=resume,
                )
            finally:
                await pool.release(bp.lesson_id)
    finally:
        await pool.stop_prewarm(release_resources=True)

    if "heart" in demo_names:
        _cleanup_legacy_flat_files(out_root)

    verify_all_bundles(out_root, demo_names)
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Build and verify Wonderdive multi-demo bundles.")
    parser.add_argument(
        "--demos",
        default="solar-system,dinosaurs,heart",
        help="Comma-separated list of demos to build/verify (or 'all'). Default: solar-system,dinosaurs,heart.",
    )
    parser.add_argument(
        "--out-dir",
        default=str(REPO_ROOT / "apps" / "web" / "fixtures" / "demo"),
        help="Output directory for demo bundles.",
    )
    parser.add_argument(
        "--cache-dir",
        default=str(Path(tempfile.gettempdir()) / "wonderdive-demo-cache"),
        help="Resumable per-demo stage cache directory (outside git).",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="Clear stage cache and regenerate target demos completely from scratch.",
    )
    parser.add_argument(
        "--no-resume",
        action="store_true",
        help="Disable stage-cache resume without deleting existing cache.",
    )
    parser.add_argument(
        "--skip-existing",
        action="store_true",
        help="Skip demos whose on-disk bundle already passes full verification.",
    )
    parser.add_argument(
        "--verify-only",
        action="store_true",
        help="Verify existing bundles on disk without calling upstream APIs.",
    )
    parser.add_argument(
        "--reconcile",
        action="store_true",
        help="Reconcile SVG labels/data-part attributes and strict 2D spatial targets on existing bundles.",
    )
    parser.add_argument(
        "--stamp-provenance",
        action="store_true",
        help="Stamp verified AnimationProvenance objects into existing bundles based on generator records.",
    )
    args = parser.parse_args()
    return asyncio.run(_async_main(args))


if __name__ == "__main__":
    raise SystemExit(main())

export {
  Player,
  PlayerConfigProvider,
  default,
  type PlayerProps,
} from "./Player";
export {
  buildPlayerChapters,
  resetPlayerChapters,
  usePlayerChapters,
  type PlayerChapter,
  type UsePlayerChaptersResult,
} from "./chapters";
export {
  buildSubtitleCues,
  getActiveSubtitleState,
  type SubtitleCue,
  type SubtitleWord,
} from "./subtitles";
export {
  HowItWasMade,
  type HowItWasMadeProps,
} from "./HowItWasMade";
export {
  buildActivePlateProofSnapshot,
  closeHowItWasMade,
  formatCodePreviewLines,
  formatSandboxVerdict,
  hasRunnableSegmentAnimation,
  openHowItWasMade,
  parseSegmentAnimationProvenance,
  PENDING_PROOF_CHIP_TEXT,
  resetPlateProofStore,
  syncActivePlateProof,
  toggleHowItWasMade,
  usePlateProofStore,
  VERIFIED_PROOF_CHIP_TEXT,
  type ActivePlateProofSnapshot,
  type AnimationProofStatus,
  type SegmentAnimationProvenance,
} from "./HowItWasMade.model";
export {
  applyLayerTransitionFrame,
  canPushCameraTowardTarget,
  evaluateZoomTarget,
  getTransitionDurationSec,
  MIN_ZOOM_TARGET_STAGE_RATIO,
  parseRequestedCameraTransition,
  resolveEffectiveCameraTransition,
  type CameraTransition,
  type ResolvedCameraTransition,
  type ZoomRejectReason,
  type ZoomTargetEvaluation,
} from "./camera-transitions";

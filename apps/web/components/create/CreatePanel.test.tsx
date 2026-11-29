import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  Composer,
  CreatePanel,
  EXAMPLE_CHIPS,
  LANGUAGE_OPTIONS,
} from "@/components/create/CreatePanel";
import {
  detectBrowserLanguage,
  LANGUAGE_STORAGE_KEY,
} from "@/components/create/language-utils";
import {
  MAX_AUDIO_BYTES,
  MAX_IMAGE_BYTES,
  MAX_PDF_BYTES,
  resolveSubmissionPrompt,
  validateUploadFile,
} from "@/components/create/upload-utils";
import { resetFlagsCache } from "@/lib/flags";

const pushMock = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: pushMock,
  }),
}));

describe("CreatePanel & Minimalist Composer (#11, #58, #66, #101)", () => {
  const createObjectUrlMock = vi.fn(
    (blob: Blob) => `blob:test-preview-${blob.size}`
  );
  const revokeObjectUrlMock = vi.fn();

  beforeEach(() => {
    pushMock.mockReset();
    resetFlagsCache();
    window.localStorage.clear();
    window.history.replaceState({}, "", "/dashboard");
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "");
    Object.defineProperty(window.navigator, "language", {
      configurable: true,
      value: "en-US",
    });
    Object.defineProperty(window.navigator, "languages", {
      configurable: true,
      value: ["en-US", "en"],
    });
    Object.defineProperty(URL, "createObjectURL", {
      writable: true,
      value: createObjectUrlMock,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      writable: true,
      value: revokeObjectUrlMock,
    });
    createObjectUrlMock.mockClear();
    revokeObjectUrlMock.mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetFlagsCache();
  });

  it("renders unified input box with inline leaf SVG, attach/settings/language controls, 'Create video', and only Try: chips outside (#101)", () => {
    const { container } = render(<CreatePanel />);

    expect(
      screen.getByRole("heading", {
        name: /learning doesn't have to be boring/i,
      })
    ).toBeInTheDocument();

    // Inline leaf SVG used in both standalone header and composer title (no broken <img>)
    const leafMarks = container.querySelectorAll('svg[data-testid="leaf-mark"]');
    expect(leafMarks.length).toBeGreaterThanOrEqual(2);
    expect(container.querySelector('img[src="/brand/leaf.svg"]')).toBeNull();

    const inputBox = screen.getByTestId("composer-input-box");
    const textarea = within(inputBox).getByLabelText(
      /what do you want to learn/i
    );
    expect(textarea).toHaveValue("");

    // Bottom row inside the unified input box: attach, settings, language (EN), and Create video
    const attachBtn = within(inputBox).getByTestId("composer-attach-button");
    expect(attachBtn).toHaveAttribute(
      "title",
      expect.stringMatching(/10 MB.*20 MB.*25 MB/)
    );

    const settingsBtn = within(inputBox).getByTestId(
      "composer-settings-trigger"
    );
    expect(settingsBtn).toHaveAttribute("aria-expanded", "false");

    const langBtn = within(inputBox).getByTestId("composer-language-trigger");
    expect(langBtn).toHaveAttribute("aria-expanded", "false");
    expect(langBtn).toHaveTextContent("EN");

    expect(
      within(inputBox).getByRole("button", { name: /^create video$/i })
    ).toBeInTheDocument();

    // Removed clutter: no expanded Audience/Style/Language rows when closed, no separate 'Attach file' text, no 'Demo mode' tag
    expect(screen.queryByText(/attach file/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/demo mode/i)).not.toBeInTheDocument();
    expect(
      screen.queryByText(/png, jpg, webp/i)
    ).not.toBeInTheDocument();

    // Outside below the box: Try: chips
    for (const chip of EXAMPLE_CHIPS) {
      expect(screen.getByRole("button", { name: chip })).toBeInTheDocument();
    }

    fireEvent.click(screen.getByRole("button", { name: "Photosynthesis" }));
    expect(textarea).toHaveValue("Photosynthesis");
  });

  it("opens accessible Settings popover and Language menu with focus trap, arrow keys, aria-expanded, and Escape dismiss (#101)", () => {
    render(<CreatePanel variant="dashboard" />);

    const settingsBtn = screen.getByTestId("composer-settings-trigger");
    const langBtn = screen.getByTestId("composer-language-trigger");

    // 1. Open Settings popover -> Audience (Kid/Teen/Adult) & Visual style segmented controls
    fireEvent.click(settingsBtn);
    expect(settingsBtn).toHaveAttribute("aria-expanded", "true");

    const settingsPopover = screen.getByTestId("composer-settings-popover");
    const teenBtn = within(settingsPopover).getByRole("button", {
      name: "Teen",
    });
    const kidBtn = within(settingsPopover).getByRole("button", { name: "Kid" });
    const adultBtn = within(settingsPopover).getByRole("button", {
      name: "Adult",
    });

    expect(teenBtn).toHaveAttribute("aria-pressed", "true");
    expect(kidBtn).toHaveAttribute("aria-pressed", "false");
    expect(adultBtn).toHaveAttribute("aria-pressed", "false");

    const cutoutBtn = within(settingsPopover).getByRole("button", {
      name: "Fastest: vector cut-out",
    });
    const photoBtn = within(settingsPopover).getByRole("button", {
      name: "Photo reveal",
    });
    const clipsBtn = within(settingsPopover).getByRole("button", {
      name: "Video clips",
    });

    expect(cutoutBtn).toHaveAttribute("aria-pressed", "true");
    expect(photoBtn).toHaveAttribute("aria-pressed", "false");
    expect(clipsBtn).toHaveAttribute("aria-pressed", "false");

    // Arrow key navigation cycles Audience from Teen -> Adult -> Kid
    fireEvent.keyDown(teenBtn, { key: "ArrowRight" });
    expect(adultBtn).toHaveAttribute("aria-pressed", "true");
    fireEvent.keyDown(adultBtn, { key: "ArrowRight" });
    expect(kidBtn).toHaveAttribute("aria-pressed", "true");

    // Focus trap inside Settings popover wraps Tab from last button back to first
    clipsBtn.focus();
    expect(document.activeElement).toBe(clipsBtn);
    fireEvent.keyDown(settingsPopover, { key: "Tab", shiftKey: false });
    expect(document.activeElement).toBe(kidBtn);

    fireEvent.keyDown(settingsPopover, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(clipsBtn);

    // Escape closes Settings popover and restores focus to settings trigger
    fireEvent.keyDown(document, { key: "Escape" });
    expect(settingsBtn).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByTestId("composer-settings-popover")
    ).not.toBeInTheDocument();
    expect(document.activeElement).toBe(settingsBtn);

    // 2. Open Language menu -> English/Deutsch/Español/Français/Português
    fireEvent.click(langBtn);
    expect(langBtn).toHaveAttribute("aria-expanded", "true");

    const langMenu = screen.getByRole("menu", { name: /lesson language/i });
    for (const lang of LANGUAGE_OPTIONS) {
      expect(
        within(langMenu).getByRole("menuitemradio", {
          name: new RegExp(lang.label),
        })
      ).toBeInTheDocument();
    }

    const enItem = within(langMenu).getByRole("menuitemradio", {
      name: /English/,
    });
    const deItem = within(langMenu).getByRole("menuitemradio", {
      name: /Deutsch/,
    });
    const ptItem = within(langMenu).getByRole("menuitemradio", {
      name: /Português/,
    });
    expect(enItem).toHaveAttribute("aria-checked", "true");

    // ArrowDown moves from English -> Deutsch and persists under LANGUAGE_STORAGE_KEY
    enItem.focus();
    fireEvent.keyDown(langMenu, { key: "ArrowDown" });
    expect(deItem).toHaveAttribute("aria-checked", "true");
    expect(langBtn).toHaveTextContent("DE");
    expect(window.localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe("de");

    // Focus trap inside Language menu wraps Tab from last item to first
    ptItem.focus();
    fireEvent.keyDown(langMenu, { key: "Tab", shiftKey: false });
    expect(document.activeElement).toBe(enItem);

    // Escape closes Language menu and restores focus to language trigger
    fireEvent.keyDown(document, { key: "Escape" });
    expect(langBtn).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(langBtn);
  });

  it("gates visual style options and upload controls behind /v1/health feature flags", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "https://api.wonderdive.test");
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          version: "1.0.0",
          flags: {
            FLAG_UPLOADS: false,
            FLAG_UPLOAD_AUDIO: false,
            FLAG_PHOTO_REVEAL: false,
            FLAG_OMNI_CLIPS: false,
          },
          configured: {
            f13: true,
            gemini: true,
            gradium: true,
            tavily: true,
            supabase: true,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    render(<CreatePanel />);

    await waitFor(() => {
      expect(
        screen.queryByTestId("composer-attach-button")
      ).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId("composer-settings-trigger"));
    const popover = screen.getByTestId("composer-settings-popover");
    expect(
      within(popover).queryByRole("button", { name: /photo reveal/i })
    ).not.toBeInTheDocument();
    expect(
      within(popover).queryByRole("button", { name: /video clips/i })
    ).not.toBeInTheDocument();
    expect(
      within(popover).getByRole("button", { name: "Fastest: vector cut-out" })
    ).toBeInTheDocument();
  });

  it("validates file types and includes per-kind byte limits in error messages client-side", () => {
    const empty = new File([], "empty.png", { type: "image/png" });
    expect(
      validateUploadFile(empty, { allowAudio: true, currentCount: 0 }).ok
    ).toBe(false);

    const unsupported = new File(["hello"], "notes.txt", {
      type: "text/plain",
    });
    const unsupportedCheck = validateUploadFile(unsupported, {
      allowAudio: true,
      currentCount: 0,
    });
    expect(unsupportedCheck.ok).toBe(false);
    if (!unsupportedCheck.ok) {
      expect(unsupportedCheck.error).toMatch(/10 MB.*20 MB.*25 MB/);
    }

    const hugeImg = new File(["x"], "huge.png", { type: "image/png" });
    Object.defineProperty(hugeImg, "size", { value: MAX_IMAGE_BYTES + 1 });
    const imgCheck = validateUploadFile(hugeImg, {
      allowAudio: true,
      currentCount: 0,
    });
    expect(imgCheck.ok).toBe(false);
    if (!imgCheck.ok) {
      expect(imgCheck.error).toMatch(/10 MB/);
    }

    const hugePdf = new File(["x"], "huge.pdf", { type: "application/pdf" });
    Object.defineProperty(hugePdf, "size", { value: MAX_PDF_BYTES + 1 });
    const pdfCheck = validateUploadFile(hugePdf, {
      allowAudio: true,
      currentCount: 0,
    });
    expect(pdfCheck.ok).toBe(false);
    if (!pdfCheck.ok) {
      expect(pdfCheck.error).toMatch(/20 MB/);
    }

    const hugeAudio = new File(["x"], "huge.mp3", { type: "audio/mpeg" });
    Object.defineProperty(hugeAudio, "size", { value: MAX_AUDIO_BYTES + 1 });
    const audioCheck = validateUploadFile(hugeAudio, {
      allowAudio: true,
      currentCount: 0,
    });
    expect(audioCheck.ok).toBe(false);
    if (!audioCheck.ok) {
      expect(audioCheck.error).toMatch(/25 MB/);
    }

    // Audio blocked when allowAudio is false
    const voiceNote = new File(["voice"], "question.webm", {
      type: "audio/webm;codecs=opus",
    });
    expect(
      validateUploadFile(voiceNote, { allowAudio: true, currentCount: 0 }).ok
    ).toBe(true);
    expect(
      validateUploadFile(voiceNote, { allowAudio: false, currentCount: 0 }).ok
    ).toBe(false);

    // Upload-only submission never leaks the raw filename into the topic prompt (#137)
    expect(
      resolveSubmissionPrompt("", ["f13-espresso-api (2).pdf"], "Default")
    ).toBe("Explain the uploaded study material");
  });

  it("uploads image, PDF, and audio as compact chips inside the input box and submits settings + language to POST /v1/lessons (#101)", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "https://api.wonderdive.test");

    let signCounter = 0;
    const putCalls: string[] = [];
    let lessonRequestBody: Record<string, unknown> | null = null;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();

      if (url.endsWith("/v1/health")) {
        return new Response(
          JSON.stringify({
            ok: true,
            version: "1.0.0",
            flags: {
              FLAG_UPLOADS: true,
              FLAG_UPLOAD_AUDIO: true,
              FLAG_PHOTO_REVEAL: true,
              FLAG_OMNI_CLIPS: true,
            },
            configured: {
              f13: true,
              gemini: true,
              gradium: true,
              tavily: true,
              supabase: true,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url.endsWith("/v1/uploads/sign")) {
        signCounter += 1;
        return new Response(
          JSON.stringify({
            upload_id: `upl-live-${signCounter}`,
            signed_url: `https://storage.wonderdive.test/signed/${signCounter}`,
            path: `uploads/user/upl-live-${signCounter}`,
            expires_in: 300,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url.startsWith("https://storage.wonderdive.test/signed/")) {
        expect(init?.method).toBe("PUT");
        putCalls.push(url);
        return new Response(null, { status: 200 });
      }

      if (url.endsWith("/v1/lessons")) {
        lessonRequestBody = JSON.parse(String(init?.body ?? "{}"));
        return new Response(
          JSON.stringify({
            lesson_id: "lesson-gears-42",
            job_id: "job-gears-42",
            status: "queued",
          }),
          { status: 202, headers: { "Content-Type": "application/json" } }
        );
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    render(<CreatePanel variant="dashboard" />);

    const inputBox = screen.getByTestId("composer-input-box");
    const fileInput = screen.getByTestId("file-upload-input");

    // 1. Reject invalid file client-side with limits included in error alert
    const badFile = new File(["nope"], "malware.exe", {
      type: "application/octet-stream",
    });
    fireEvent.change(fileInput, { target: { files: [badFile] } });
    const alertBanner = await screen.findByRole("alert");
    expect(alertBanner).toHaveTextContent(/unsupported file format/i);
    expect(alertBanner).toHaveTextContent(/10 MB.*20 MB.*25 MB/);
    expect(signCounter).toBe(0);

    // 2. Attach valid image, PDF, and audio
    const imgFile = new File(["pngbytes"], "diagram.png", {
      type: "image/png",
    });
    const pdfFile = new File(["pdfbytes"], "worksheet.pdf", {
      type: "application/pdf",
    });
    const audioFile = new File(["mp3bytes"], "voice-note.mp3", {
      type: "audio/mpeg",
    });

    fireEvent.change(fileInput, {
      target: { files: [imgFile, pdfFile, audioFile] },
    });

    await waitFor(() => {
      expect(putCalls).toHaveLength(3);
    });

    // Verify compact chips rendered inside the unified input box (name, size, ×)
    const tray = within(inputBox).getByRole("list", { name: "Attached files" });
    expect(within(tray).getByAltText("Preview of diagram.png")).toBeInTheDocument();
    expect(within(tray).getByText("worksheet.pdf")).toBeInTheDocument();
    expect(within(tray).getByText("voice-note.mp3")).toBeInTheDocument();
    expect(within(tray).getAllByText("8 B")).toHaveLength(3);

    // Remove the PDF before submitting
    fireEvent.click(
      within(tray).getByRole("button", { name: "Remove worksheet.pdf" })
    );
    expect(within(tray).queryByText("worksheet.pdf")).not.toBeInTheDocument();

    // Remove the image and verify revokeObjectURL was called
    fireEvent.click(
      within(tray).getByRole("button", { name: "Remove diagram.png" })
    );
    expect(revokeObjectUrlMock).toHaveBeenCalledTimes(1);

    // Open Settings popover -> pick Adult audience + Photo reveal style
    fireEvent.click(screen.getByTestId("composer-settings-trigger"));
    const settingsPopover = screen.getByTestId("composer-settings-popover");
    fireEvent.click(within(settingsPopover).getByRole("button", { name: "Adult" }));
    fireEvent.click(
      within(settingsPopover).getByRole("button", { name: "Photo reveal" })
    );

    // Open Language menu -> pick Español
    fireEvent.click(screen.getByTestId("composer-language-trigger"));
    fireEvent.click(
      screen.getByRole("menuitemradio", { name: /Español/ })
    );
    expect(screen.getByTestId("composer-language-trigger")).toHaveTextContent(
      "ES"
    );

    const textarea = screen.getByLabelText(/what do you want to learn/i);
    fireEvent.change(textarea, {
      target: { value: "How do bike gears work?" },
    });

    // Shift+Enter should NOT submit
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });
    expect(pushMock).not.toHaveBeenCalled();

    // Enter without Shift submits
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });

    await waitFor(() => {
      expect(pushMock).toHaveBeenCalledWith("/lesson/lesson-gears-42");
    });

    expect(lessonRequestBody).toEqual({
      prompt: "How do bike gears work?",
      upload_ids: ["upl-live-3"],
      audience: "adult",
      style: "photo",
      language: "es",
    });
  });

  it("defaults language picker from browser locale, persists overrides in localStorage, supports arrow keys, and sends language in POST /v1/lessons (#58, #101)", async () => {
    expect(detectBrowserLanguage({ languages: ["ja-JP", "es-MX"] })).toBe("es");
    expect(
      detectBrowserLanguage({ languages: ["zh-CN"], language: "zh-CN" })
    ).toBe("en");

    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "https://api.wonderdive.test");
    Object.defineProperty(window.navigator, "language", {
      configurable: true,
      value: "es-ES",
    });
    Object.defineProperty(window.navigator, "languages", {
      configurable: true,
      value: ["es-ES", "en-US"],
    });

    const submittedBodies: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/v1/health")) {
        return new Response(
          JSON.stringify({
            ok: true,
            version: "1.0.0",
            flags: {
              FLAG_UPLOADS: true,
              FLAG_UPLOAD_AUDIO: true,
              FLAG_PHOTO_REVEAL: true,
              FLAG_OMNI_CLIPS: true,
            },
            configured: {
              f13: true,
              gemini: true,
              gradium: true,
              tavily: true,
              supabase: true,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.endsWith("/v1/lessons")) {
        submittedBodies.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(
          JSON.stringify({
            lesson_id: `lesson-lang-${submittedBodies.length}`,
            job_id: `job-lang-${submittedBodies.length}`,
            status: "queued",
          }),
          { status: 202, headers: { "Content-Type": "application/json" } }
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const { unmount } = render(<CreatePanel />);

    // Browser locale es-ES preselects Español (ES)
    const langTrigger = screen.getByTestId("composer-language-trigger");
    expect(langTrigger).toHaveTextContent("ES");

    // Submit in Español via 'Create video'
    const textarea = screen.getByLabelText(/what do you want to learn/i);
    fireEvent.change(textarea, {
      target: { value: "¿Cómo bombea la sangre el corazón?" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^create video$/i }));

    await waitFor(() => {
      expect(submittedBodies).toHaveLength(1);
    });
    expect(submittedBodies[0]).toMatchObject({
      prompt: "¿Cómo bombea la sangre el corazón?",
      language: "es",
    });

    // Open language menu: ArrowDown moves Español -> Français, then clicking Deutsch persists "de"
    fireEvent.click(langTrigger);
    const langMenu = screen.getByRole("menu", { name: /lesson language/i });
    const esItem = within(langMenu).getByRole("menuitemradio", {
      name: /Español/,
    });
    const frItem = within(langMenu).getByRole("menuitemradio", {
      name: /Français/,
    });
    const deItem = within(langMenu).getByRole("menuitemradio", {
      name: /Deutsch/,
    });

    esItem.focus();
    fireEvent.keyDown(langMenu, { key: "ArrowDown" });
    expect(frItem).toHaveAttribute("aria-checked", "true");
    expect(window.localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe("fr");

    fireEvent.click(deItem);
    expect(window.localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe("de");
    expect(langTrigger).toHaveTextContent("DE");

    unmount();

    // Remount with English browser locale: persisted "de" takes precedence
    Object.defineProperty(window.navigator, "language", {
      configurable: true,
      value: "en-US",
    });
    Object.defineProperty(window.navigator, "languages", {
      configurable: true,
      value: ["en-US"],
    });

    render(<CreatePanel />);
    expect(screen.getByTestId("composer-language-trigger")).toHaveTextContent(
      "DE"
    );

    fireEvent.change(screen.getByLabelText(/what do you want to learn/i), {
      target: { value: "Wie pumpt das Herz Blut?" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^create video$/i }));

    await waitFor(() => {
      expect(submittedBodies).toHaveLength(2);
    });
    expect(submittedBodies[1]).toMatchObject({
      prompt: "Wie pumpt das Herz Blut?",
      language: "de",
    });
  });

  it("navigates to /lesson/heart in fixture mode when typing a topic and clicking 'Create video'", async () => {
    render(<CreatePanel variant="dashboard" />);

    const textarea = screen.getByLabelText(/what do you want to learn/i);
    fireEvent.change(textarea, { target: { value: "Photosynthesis" } });
    fireEvent.click(screen.getByRole("button", { name: /^create video$/i }));

    await waitFor(() => {
      expect(pushMock).toHaveBeenCalledWith("/lesson/heart");
    });
  });

  it("renders Composer modal variant where Escape closes popovers first then modal, and 'Create video' posts to POST /v1/lessons (#101)", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "https://api.wonderdive.test");
    const onClose = vi.fn();
    let submittedPayload: Record<string, unknown> | null = null;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/v1/health")) {
        return new Response(
          JSON.stringify({
            ok: true,
            version: "1.0.0",
            flags: {
              FLAG_UPLOADS: true,
              FLAG_UPLOAD_AUDIO: true,
              FLAG_PHOTO_REVEAL: true,
              FLAG_OMNI_CLIPS: false,
            },
            configured: {
              f13: true,
              gemini: true,
              gradium: true,
              tavily: true,
              supabase: true,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.endsWith("/v1/lessons")) {
        submittedPayload = JSON.parse(String(init?.body ?? "{}"));
        return new Response(
          JSON.stringify({
            lesson_id: "lesson-modal-99",
            job_id: "job-modal-99",
            status: "queued",
          }),
          { status: 202, headers: { "Content-Type": "application/json" } }
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const { rerender } = render(
      <Composer
        variant="modal"
        open={false}
        onClose={onClose}
        initialTopic="Why is the sky blue?"
      />
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    rerender(
      <Composer
        variant="modal"
        open={true}
        onClose={onClose}
        initialTopic="Why is the sky blue?"
        initialAudience="kid"
        initialStyle="photo"
      />
    );

    const dialog = screen.getByRole("dialog");
    expect(dialog).toBeInTheDocument();
    expect(screen.getByLabelText(/what do you want to learn/i)).toHaveValue(
      "Why is the sky blue?"
    );

    // Open Settings popover inside modal: first Escape closes ONLY the popover, NOT the modal
    fireEvent.click(
      within(dialog).getByTestId("composer-settings-trigger")
    );
    expect(
      within(dialog).getByTestId("composer-settings-popover")
    ).toBeInTheDocument();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(
      within(dialog).queryByTestId("composer-settings-popover")
    ).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    // Second Escape (with no popover open) closes the modal
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Close button also closes the modal
    fireEvent.click(screen.getByRole("button", { name: /close composer/i }));
    expect(onClose).toHaveBeenCalledTimes(2);

    // Selecting Português in language menu and submitting calls POST /v1/lessons -> /lesson/<id>
    fireEvent.click(
      within(dialog).getByTestId("composer-language-trigger")
    );
    fireEvent.click(
      within(dialog).getByRole("menuitemradio", { name: /Português/ })
    );
    fireEvent.click(
      within(dialog).getByRole("button", { name: /^create video$/i })
    );

    await waitFor(() => {
      expect(pushMock).toHaveBeenCalledWith("/lesson/lesson-modal-99");
    });
    expect(submittedPayload).toEqual({
      prompt: "Why is the sky blue?",
      upload_ids: [],
      audience: "kid",
      style: "photo",
      language: "pt",
    });
  });
});

/* eslint-disable @typescript-eslint/no-explicit-any */
import { test, expect } from "@playwright/test";
import { setupMockEnvironment, seedDatabase } from "./helpers";
import fs from "fs";

const TINY_JPEG_DATA_URL =
  "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==";

test.describe("Screen Video Suite", () => {
  test("toggles Screen Video in Settings and RecordingControls, and hides when display media is unavailable", async ({
    page,
  }) => {
    await setupMockEnvironment(page, { seedConfig: true });
    await page.goto("/");

    await page.getByRole("button", { name: "+ New Session" }).click();

    // Quick toggle in RecordingControls
    const toggleBtn = page.getByRole("button", { name: /Screen: Off/i });
    await expect(toggleBtn).toBeVisible();
    await toggleBtn.click();
    await expect(
      page.getByRole("button", { name: /Screen: On/i }),
    ).toBeVisible();

    await expect
      .poll(() =>
        page.evaluate(
          () =>
            JSON.parse(localStorage.getItem("transcribee:config") || "{}")
              .enableScreenVideo,
        ),
      )
      .toBe(true);

    // Disable via Settings Drawer
    await page.locator('button[title="Open Settings"]').click();
    const screenCheckbox = page.locator('input[name="enableScreenVideo"]');
    await expect(screenCheckbox).toBeChecked();
    await screenCheckbox.uncheck();
    await page.getByRole("button", { name: "Save", exact: true }).click();

    await expect(
      page.getByRole("button", { name: /Screen: Off/i }),
    ).toBeVisible();
  });

  test("hides quick Screen Video toggle and disables Settings checkbox when display media is unsupported", async ({
    page,
  }) => {
    await setupMockEnvironment(page, {
      seedConfig: true,
      disableDisplayMedia: true,
    });
    await page.goto("/");

    await page.getByRole("button", { name: "+ New Session" }).click();
    await expect(page.getByRole("button", { name: /Screen:/i })).toHaveCount(0);

    await page.locator('button[title="Open Settings"]').click();
    await expect(
      page.locator('input[name="enableScreenVideo"]'),
    ).toBeDisabled();
  });

  test("captures live screen preview, manual snapshots, lightbox context, and stops screen share independently of audio", async ({
    page,
  }) => {
    await setupMockEnvironment(page, {
      seedConfig: { enableScreenVideo: true, audioRouting: "mic-only" },
    });
    await page.goto("/");

    await page.getByRole("button", { name: "+ New Session" }).click();
    await page.getByRole("button", { name: /🎙️ Start Recording/i }).click();
    await expect(page.getByText("GOOD", { exact: true })).toBeVisible();
    await expect(page.getByText("Live Screen")).toBeVisible();

    // Verify live preview video has active srcObject
    const hasSrcObject = await page.evaluate(() => {
      const video = document.querySelector("video") as HTMLVideoElement | null;
      return Boolean(video && video.srcObject);
    });
    expect(hasSrcObject).toBe(true);

    // Wait briefly for initial frame capture and draw a second slide
    await expect(
      page.getByRole("button", { name: /Screen Moments \(1\)/i }),
    ).toBeVisible({ timeout: 5000 });

    await page.evaluate(() => {
      (window as any).__drawMockScreen?.("Screen 2: Architecture", "#065f46");
    });
    await page.waitForTimeout(150);
    await page.getByRole("button", { name: /📸 Capture Moment/i }).click();

    await expect(
      page.getByRole("button", { name: /Screen Moments \(2\)/i }),
    ).toBeVisible({ timeout: 5000 });

    // Open Lightbox on the first captured moment
    await page.getByRole("button", { name: /Screen moment at/i }).first().click();
    const dialog = page.getByRole("dialog", { name: "Screen frame preview" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText("1 / 2")).toBeVisible();
    await expect(dialog.getByText("Hello world")).toBeVisible();
    await dialog.getByRole("button", { name: "Next frame" }).click();
    await expect(dialog.getByText("2 / 2")).toBeVisible();
    await dialog.getByRole("button", { name: "Close frame preview" }).click();

    // Stop screen share mid-recording while keeping audio recording active
    await page.getByRole("button", { name: "Stop Screen", exact: true }).click();
    await expect(page.getByText("Live Screen")).toBeHidden();
    await expect(
      page.getByRole("button", { name: /⏹️ Stop Recording/i }),
    ).toBeVisible();

    // Stop audio recording
    await page.getByRole("button", { name: /⏹️ Stop Recording/i }).click();
    await expect(
      page.getByRole("button", { name: /🎙️ Start Recording/i }),
    ).toBeVisible();

    // Confirm video chunks and frames were saved in IndexedDB
    const counts = await page.evaluate(async () => {
      const req = indexedDB.open("TranscribeeDB");
      const db = await new Promise<IDBDatabase>((res) => {
        req.onsuccess = () => res(req.result);
      });
      const tx = db.transaction(["videoChunks", "videoFrames"], "readonly");
      const countOf = (name: string) =>
        new Promise<number>((res) => {
          const r = tx.objectStore(name).count();
          r.onsuccess = () => res(r.result);
        });
      const out = {
        videoChunks: await countOf("videoChunks"),
        videoFrames: await countOf("videoFrames"),
      };
      db.close();
      return out;
    });
    expect(counts.videoChunks).toBeGreaterThanOrEqual(1);
    expect(counts.videoFrames).toBeGreaterThanOrEqual(2);

    // Export WebM and verify valid EBML header bytes
    await page.getByRole("button", { name: "Export Menu" }).click();
    const downloadPromise = page.waitForEvent("download");
    await page.getByRole("button", { name: /Screen Video \(\.webm\)/i }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/\.webm$/);
    const filePath = await download.path();
    const buf = fs.readFileSync(filePath!);
    expect(buf.length).toBeGreaterThan(4);
    expect(buf[0]).toBe(0x1a);
    expect(buf[1]).toBe(0x45);
    expect(buf[2]).toBe(0xdf);
    expect(buf[3]).toBe(0xa3);
  });

  test("shares a single getDisplayMedia call when speaker-only audio and screen video are both enabled", async ({
    page,
  }) => {
    await setupMockEnvironment(page, {
      seedConfig: { enableScreenVideo: true, audioRouting: "speaker-only" },
    });
    await page.goto("/");

    await page.getByRole("button", { name: "+ New Session" }).click();
    await page.getByRole("button", { name: /🎙️ Start Recording/i }).click();
    await expect(page.getByText("Live Screen")).toBeVisible();

    const displayCalls = await page.evaluate(
      () => (window as any).__displayMediaCalls,
    );
    expect(displayCalls).toBe(1);

    await page.getByRole("button", { name: /⏹️ Stop Recording/i }).click();
  });

  test("supports synchronized video playback, view modes, captions, gap overlay, and frame seeking", async ({
    page,
  }) => {
    await setupMockEnvironment(page, { seedConfig: true });
    await page.goto("/");

    await seedDatabase(page, {
      sessions: [
        {
          id: "sess-video-play",
          createdAt: "2026-01-01T10:00:00.000Z",
          title: "Video Playback Demo",
        },
      ],
      transcripts: [
        {
          id: "tv-1",
          sessionId: "sess-video-play",
          speakerId: "1",
          text: "Opening slide explanation",
          isFinal: true,
          startTimestamp: 0,
          endTimestamp: 1000,
          duration: 1000,
          language: "en",
        },
        {
          id: "tv-2",
          sessionId: "sess-video-play",
          speakerId: "2",
          text: "Audio only discussion gap",
          isFinal: true,
          startTimestamp: 2000,
          endTimestamp: 3500,
          duration: 1500,
          language: "en",
        },
      ],
      audioChunks: [
        {
          sessionId: "sess-video-play",
          startTimestamp: 0,
          sampleLength: 64000, // 4s
        },
      ],
      videoChunks: [
        {
          sessionId: "sess-video-play",
          segmentId: "seg-1",
          startTimestamp: 0,
          endTimestamp: 1500,
        },
      ],
      videoFrames: [
        {
          id: "vf-1",
          sessionId: "sess-video-play",
          timestamp: 0,
          dataUrl: TINY_JPEG_DATA_URL,
          width: 320,
          height: 180,
          isManual: true,
        },
        {
          id: "vf-2",
          sessionId: "sess-video-play",
          timestamp: 1000,
          dataUrl: TINY_JPEG_DATA_URL,
          width: 320,
          height: 180,
        },
      ],
    });
    await page.reload();

    await page.getByText("Video Playback Demo").click();
    await page
      .locator("div.hidden.lg\\:flex")
      .getByRole("button", { name: /🔊 Playback/i })
      .click();

    const videoEl = page.locator("video");
    await expect(videoEl).toHaveAttribute("src", /^blob:/);

    // Captions overlay visible by default for active transcript at t=0
    await expect(page.getByText("S1:")).toBeVisible();
    await expect(page.getByRole("button", { name: "CC" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await page.getByRole("button", { name: "CC" }).click();
    await expect(page.getByText("S1:")).toBeHidden();
    await page.getByRole("button", { name: "CC" }).click();

    // Theater & Hide view mode toggles
    await page.getByRole("button", { name: "theater", exact: true }).click();
    await expect(videoEl).toBeVisible();
    await page.getByRole("button", { name: "hidden", exact: true }).click();
    await expect(videoEl).toHaveCount(0);
    await page.getByRole("button", { name: "compact", exact: true }).click();
    await expect(videoEl).toBeVisible();

    // Speed change syncs to <video>
    await page.getByRole("button", { name: "1.5x" }).click();
    const videoRate = await videoEl.evaluate(
      (el: HTMLVideoElement) => el.playbackRate,
    );
    expect(videoRate).toBe(1.5);

    // Seek to transcript inside audio-only gap (t=2.0s) -> shows gap overlay + Jump to video
    await page.locator("#transcript-card-tv-2").click();
    await expect(page.getByText(/No screen video at/i)).toBeVisible();
    await page.getByRole("button", { name: /Jump to video/i }).click();
    await expect(videoEl).toHaveAttribute("src", /^blob:/);

    // Click Screen Moments frame thumbnail to seek
    await page
      .getByRole("button", { name: "Screen moment at 0:01", exact: true })
      .click();
    const seekedAudioTime = await page
      .locator("audio")
      .evaluate((el: HTMLAudioElement) => el.currentTime);
    expect(seekedAudioTime).toBeCloseTo(1, 0);
  });

  test("sends multimodal inlineData frames to Gemini Chat, respects Screen Context toggle, and supports Ask AI pinning", async ({
    page,
  }) => {
    await setupMockEnvironment(page, { seedConfig: true });
    await page.goto("/");

    await seedDatabase(page, {
      sessions: [
        {
          id: "sess-chat-vid",
          createdAt: "2026-01-01T10:00:00.000Z",
          title: "Multimodal Chat Session",
        },
      ],
      transcripts: [
        {
          id: "tc-1",
          sessionId: "sess-chat-vid",
          speakerId: "1",
          text: "Reviewing the Q4 revenue chart",
          isFinal: true,
          startTimestamp: 0,
          endTimestamp: 2000,
          duration: 2000,
          language: "en",
        },
      ],
      videoFrames: [
        {
          id: "cf-1",
          sessionId: "sess-chat-vid",
          timestamp: 500,
          dataUrl: TINY_JPEG_DATA_URL,
          width: 320,
          height: 180,
          isManual: true,
        },
      ],
    });
    await page.reload();

    await page.getByText("Multimodal Chat Session").click();

    // Screen Context toggle visible with frame count
    const ctxToggle = page.getByRole("button", { name: /Screen Context/i });
    await expect(ctxToggle).toBeVisible();
    await expect(ctxToggle).toContainText("1 frame");
    await expect(ctxToggle).toHaveAttribute("aria-pressed", "true");

    // 1. Send with Screen Context ON -> request includes inlineData + [Screen at ...]
    await page
      .getByPlaceholder("Type your question...")
      .fill("What is on the slide?");
    await page.getByRole("button", { name: "Send" }).click();
    await expect(
      page.getByText("This is a mock response from Gemini", { exact: false }),
    ).toBeVisible();

    const firstReqParts = await page.evaluate(() => {
      const req = (window as any).__geminiRequests?.[0];
      return req?.contents?.flatMap((c: any) => c.parts ?? []) ?? [];
    });
    expect(
      firstReqParts.some(
        (p: any) => p.inlineData?.mimeType === "image/jpeg" && p.inlineData?.data,
      ),
    ).toBe(true);
    expect(
      firstReqParts.some(
        (p: any) => typeof p.text === "string" && p.text.includes("[Screen at"),
      ),
    ).toBe(true);

    // 2. Toggle Screen Context OFF -> text-only request
    await ctxToggle.click();
    await expect(ctxToggle).toHaveAttribute("aria-pressed", "false");
    await expect(ctxToggle).toContainText("Off");

    await page
      .getByPlaceholder("Type your question...")
      .fill("Summarize text only");
    await page.getByRole("button", { name: "Send" }).click();
    await expect
      .poll(() =>
        page.evaluate(() => (window as any).__geminiRequests?.length ?? 0),
      )
      .toBe(2);

    const secondReqParts = await page.evaluate(() => {
      const req = (window as any).__geminiRequests?.[1];
      return req?.contents?.flatMap((c: any) => c.parts ?? []) ?? [];
    });
    expect(secondReqParts.some((p: any) => Boolean(p.inlineData))).toBe(false);

    // 3. Pin frame from Lightbox via "Ask AI" even while global Screen Context is OFF
    await page.getByRole("button", { name: /Screen moment at/i }).click();
    const dialog = page.getByRole("dialog", { name: "Screen frame preview" });
    await dialog.getByRole("button", { name: /🤖 Ask AI/i }).click();

    await expect(page.getByText(/Pinned screen @/i)).toBeVisible();
    await page
      .getByPlaceholder("Type your question...")
      .fill("Explain this pinned frame");
    await page.getByRole("button", { name: "Send" }).click();

    await expect
      .poll(() =>
        page.evaluate(() => (window as any).__geminiRequests?.length ?? 0),
      )
      .toBe(3);

    const thirdReqParts = await page.evaluate(() => {
      const req = (window as any).__geminiRequests?.[2];
      return req?.contents?.flatMap((c: any) => c.parts ?? []) ?? [];
    });
    expect(
      thirdReqParts.some((p: any) => p.inlineData?.mimeType === "image/jpeg"),
    ).toBe(true);
    await expect(page.getByText(/Pinned screen @/i)).toBeHidden();
  });

  test("alerts when exporting video with no recording, and cleans up video stores on session delete", async ({
    page,
  }) => {
    await setupMockEnvironment(page, { seedConfig: true });
    await page.goto("/");

    await page.getByRole("button", { name: "+ New Session" }).click();

    let alertMsg = "";
    page.once("dialog", async (d) => {
      alertMsg = d.message();
      await d.accept();
    });
    await page.getByRole("button", { name: "Export Menu" }).click();
    await page.getByRole("button", { name: /Screen Video \(\.webm\)/i }).click();
    await expect
      .poll(() => alertMsg)
      .toBe("No screen video recorded for this session yet.");

    // Seed session with video data, reload to verify persistence, then delete
    await seedDatabase(page, {
      sessions: [
        {
          id: "sess-del-vid",
          createdAt: "2026-01-01T10:00:00.000Z",
          title: "Delete Video Session",
        },
      ],
      videoChunks: [
        {
          sessionId: "sess-del-vid",
          segmentId: "seg-del",
          startTimestamp: 0,
          endTimestamp: 1000,
        },
      ],
      videoFrames: [
        {
          id: "vf-del",
          sessionId: "sess-del-vid",
          timestamp: 100,
          dataUrl: TINY_JPEG_DATA_URL,
          width: 320,
          height: 180,
        },
      ],
    });
    await page.reload();

    const row = page.locator("div", { hasText: "Delete Video Session" }).filter({
      has: page.locator('button[title="Delete session"]'),
    }).last();
    await expect(row).toBeVisible();

    page.once("dialog", (d) => d.accept());
    await row.locator('button[title="Delete session"]').click();
    await expect(page.getByText("Delete Video Session")).toBeHidden();

    const remaining = await page.evaluate(async () => {
      const req = indexedDB.open("TranscribeeDB");
      const db = await new Promise<IDBDatabase>((res) => {
        req.onsuccess = () => res(req.result);
      });
      const tx = db.transaction(["videoChunks", "videoFrames"], "readonly");
      const countOf = (name: string) =>
        new Promise<number>((res) => {
          const r = tx.objectStore(name).count();
          r.onsuccess = () => res(r.result);
        });
      const out = {
        videoChunks: await countOf("videoChunks"),
        videoFrames: await countOf("videoFrames"),
      };
      db.close();
      return out;
    });
    expect(remaining).toEqual({ videoChunks: 0, videoFrames: 0 });
  });
});

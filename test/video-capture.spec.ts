/* eslint-disable @typescript-eslint/no-explicit-any */
import { test, expect } from "@playwright/test";
import { setupMockEnvironment, seedDatabase } from "./helpers";
import fs from "fs";

const TINY_JPEG_DATA_URL =
  "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==";

test.describe("Video Capture Suite", () => {
  test("provides a single Video toggle in the Live header and source selector in Settings (no duplicate in Settings or RecordingControls)", async ({
    page,
  }) => {
    await setupMockEnvironment(page, { seedConfig: true });
    await page.goto("/");

    await page.getByRole("button", { name: "+ New Session" }).click();

    // Exactly one Video toggle button in the Live view
    const toggleBtn = page.getByRole("button", { name: /Video: Off/i });
    await expect(toggleBtn).toBeVisible();
    await expect(page.getByRole("button", { name: /Video:/i })).toHaveCount(1);
    await toggleBtn.click();
    await expect(
      page.getByRole("button", { name: /Video: On/i }),
    ).toBeVisible();

    await expect
      .poll(() =>
        page.evaluate(
          () =>
            JSON.parse(localStorage.getItem("transcribee:config") || "{}")
              .enableVideoCapture,
        ),
      )
      .toBe(true);

    // Settings has Video Capture Source select and NO redundant enable checkbox
    await page.locator('button[title="Open Settings"]').click();
    await expect(page.locator('input[name="enableScreenVideo"]')).toHaveCount(0);
    const sourceSelect = page.locator('select[name="videoCaptureSource"]');
    await expect(sourceSelect).toHaveValue("screen");
    await sourceSelect.selectOption("camera");
    await page.getByRole("button", { name: "Save", exact: true }).click();

    await expect
      .poll(() =>
        page.evaluate(
          () =>
            JSON.parse(localStorage.getItem("transcribee:config") || "{}")
              .videoCaptureSource,
        ),
      )
      .toBe("camera");
  });

  test("captures camera video via getUserMedia when source is set to camera", async ({
    page,
  }) => {
    await setupMockEnvironment(page, {
      seedConfig: {
        enableVideoCapture: true,
        videoCaptureSource: "camera",
        audioRouting: "mic-only",
      },
    });
    await page.goto("/");

    await page.getByRole("button", { name: "+ New Session" }).click();
    await page.getByRole("button", { name: /🎙️ Start Recording/i }).click();
    await expect(page.getByText("GOOD", { exact: true })).toBeVisible();
    await expect(page.getByText("Live Video")).toBeVisible();
    await expect(page.getByText("Camera", { exact: true })).toBeVisible();

    const calls = await page.evaluate(() => ({
      camera: (window as any).__cameraMediaCalls,
      display: (window as any).__displayMediaCalls,
    }));
    expect(calls).toEqual({ camera: 1, display: 0 });

    await page.getByRole("button", { name: /⏹️ Stop Recording/i }).click();
  });

  test("hides Video toggle in header when selected screen source is unsupported and allows switching to camera", async ({
    page,
  }) => {
    await setupMockEnvironment(page, {
      seedConfig: { videoCaptureSource: "screen" },
      disableDisplayMedia: true,
    });
    await page.goto("/");

    await page.getByRole("button", { name: "+ New Session" }).click();
    await expect(page.getByRole("button", { name: /Video:/i })).toHaveCount(0);

    await page.locator('button[title="Open Settings"]').click();
    const screenOption = page.locator(
      'select[name="videoCaptureSource"] option[value="screen"]',
    );
    await expect(screenOption).toBeDisabled();
  });

  test("captures live video preview, manual snapshots, lightbox without redundant timestamps, and exports WebM with and without subtitles", async ({
    page,
  }) => {
    await setupMockEnvironment(page, {
      seedConfig: {
        enableVideoCapture: true,
        videoCaptureSource: "screen",
        audioRouting: "mic-only",
      },
    });
    await page.goto("/");

    await page.getByRole("button", { name: "+ New Session" }).click();
    await page.getByRole("button", { name: /🎙️ Start Recording/i }).click();
    await expect(page.getByText("GOOD", { exact: true })).toBeVisible();
    await expect(page.getByText("Live Video")).toBeVisible();

    // Verify live preview video has active srcObject
    const hasSrcObject = await page.evaluate(() => {
      const video = document.querySelector("video") as HTMLVideoElement | null;
      return Boolean(video && video.srcObject);
    });
    expect(hasSrcObject).toBe(true);

    await expect(
      page.getByRole("button", { name: /Video Moments \(1\)/i }),
    ).toBeVisible({ timeout: 5000 });

    await page.evaluate(() => {
      (window as any).__drawMockScreen?.("Slide 2: Architecture", "#065f46");
    });
    await page.waitForTimeout(150);
    await page.getByRole("button", { name: /📸 Capture Moment/i }).click();

    await expect(
      page.getByRole("button", { name: /Video Moments \(2\)/i }),
    ).toBeVisible({ timeout: 5000 });

    // Open Lightbox on the first captured moment -> matching transcript supplies sole timestamp
    await page.getByRole("button", { name: /Video moment at/i }).first().click();
    const dialog = page.getByRole("dialog", { name: "Video frame preview" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText("1 / 2")).toBeVisible();
    await expect(dialog.getByText("Hello world")).toBeVisible();
    await expect(dialog.getByText("Speaker 1 · 0:00")).toBeVisible();
    // Header has no separate duplicate timestamp badge when transcript excerpt is shown
    await expect(
      dialog.locator("span.bg-violet-600\\/30"),
    ).toHaveCount(0);

    await dialog.getByRole("button", { name: "Next frame" }).click();
    await expect(dialog.getByText("2 / 2")).toBeVisible();
    await dialog.getByRole("button", { name: "Previous frame" }).click();
    await expect(dialog.getByText("1 / 2")).toBeVisible();
    await dialog.getByRole("button", { name: "Close frame preview" }).click();

    // Stop video via the single header button while keeping audio recording active
    await page.getByRole("button", { name: /Stop Video/i }).click();
    await expect(page.getByText("Live Video")).toBeHidden();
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

    // Go to Export tab -> default is With Subtitles
    await page
      .locator("div.hidden.lg\\:flex")
      .getByRole("button", { name: /📥 Export/i })
      .click();
    await expect(
      page.getByRole("button", { name: "With Subtitles", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
    const subDownloadPromise = page.waitForEvent("download");
    await page
      .getByRole("button", { name: /Export Video \+ Subtitles \(\.webm\)/i })
      .click();
    const subDownload = await subDownloadPromise;
    expect(subDownload.suggestedFilename()).toMatch(/-subtitled\.webm$/);
    const subPath = await subDownload.path();
    const subBuf = fs.readFileSync(subPath!);
    expect(subBuf.length).toBeGreaterThan(4);
    expect(subBuf[0]).toBe(0x1a);
    expect(subBuf[1]).toBe(0x45);
    expect(subBuf[2]).toBe(0xdf);
    expect(subBuf[3]).toBe(0xa3);
    const subText = subBuf.toString("latin1");
    expect(subText).toContain("D_WEBVTT/SUBTITLES");
    expect(subText).toContain("Speaker 1: Hello world");
    expect(subText).toContain("(Hola mundo)");

    // Export without subtitles
    await page
      .getByRole("button", { name: "Without Subtitles", exact: true })
      .click();
    const downloadPromise = page.waitForEvent("download");
    await page
      .getByRole("button", { name: "Export Video (.webm)", exact: false })
      .click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/\.webm$/);
    expect(download.suggestedFilename()).not.toContain("-subtitled");
    const filePath = await download.path();
    const buf = fs.readFileSync(filePath!);
    expect(buf.length).toBeGreaterThan(4);
    expect(buf[0]).toBe(0x1a);
    expect(buf[1]).toBe(0x45);
    expect(buf[2]).toBe(0xdf);
    expect(buf[3]).toBe(0xa3);
    expect(buf.toString("latin1")).not.toContain("D_WEBVTT/SUBTITLES");
  });

  test("shares a single getDisplayMedia call when speaker-only audio and screen video are both enabled", async ({
    page,
  }) => {
    await setupMockEnvironment(page, {
      seedConfig: {
        enableVideoCapture: true,
        videoCaptureSource: "screen",
        audioRouting: "speaker-only",
      },
    });
    await page.goto("/");

    await page.getByRole("button", { name: "+ New Session" }).click();
    await page.getByRole("button", { name: /🎙️ Start Recording/i }).click();
    await expect(page.getByText("Live Video")).toBeVisible();

    const displayCalls = await page.evaluate(
      () => (window as any).__displayMediaCalls,
    );
    expect(displayCalls).toBe(1);

    await page.getByRole("button", { name: /⏹️ Stop Recording/i }).click();
  });

  test("enables screen video mid-recording by reusing audioCapture display stream without green screen", async ({
    page,
  }) => {
    await setupMockEnvironment(page, {
      seedConfig: {
        enableVideoCapture: false,
        videoCaptureSource: "screen",
        audioRouting: "speaker-only",
      },
    });
    await page.goto("/");

    await page.getByRole("button", { name: "+ New Session" }).click();
    await expect(
      page.getByRole("button", { name: /Video: Off/i }),
    ).toBeVisible();
    await page.getByRole("button", { name: /🎙️ Start Recording/i }).click();
    await expect(page.getByText("GOOD", { exact: true })).toBeVisible();
    await expect(page.getByText("Live Video")).toBeHidden();
    expect(
      await page.evaluate(() => (window as any).__displayMediaCalls),
    ).toBe(1);

    // Turn video ON mid-recording -> must reuse existing display stream
    await page.getByRole("button", { name: /Start Video/i }).click();
    await expect(page.getByText("Live Video")).toBeVisible();
    expect(
      await page.evaluate(() => (window as any).__displayMediaCalls),
    ).toBe(1);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const video = document.querySelector(
            "video",
          ) as HTMLVideoElement | null;
          return {
            hasSrc: Boolean(video?.srcObject),
            width: video?.videoWidth ?? 0,
          };
        }),
      )
      .toEqual({ hasSrc: true, width: 320 });
    await expect(
      page.getByRole("button", { name: /Video Moments \(1\)/i }),
    ).toBeVisible({ timeout: 5000 });

    // Turn video OFF -> keep audio recording running
    await page.getByRole("button", { name: /Stop Video/i }).click();
    await expect(page.getByText("Live Video")).toBeHidden();
    await expect(
      page.getByRole("button", { name: /⏹️ Stop Recording/i }),
    ).toBeVisible();

    // Turn video ON again -> still single getDisplayMedia call and healthy live preview
    await page.getByRole("button", { name: /Start Video/i }).click();
    await expect(page.getByText("Live Video")).toBeVisible();
    expect(
      await page.evaluate(() => (window as any).__displayMediaCalls),
    ).toBe(1);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const video = document.querySelector(
            "video",
          ) as HTMLVideoElement | null;
          return video?.videoWidth ?? 0;
        }),
      )
      .toBeGreaterThanOrEqual(160);

    await page.getByRole("button", { name: /⏹️ Stop Recording/i }).click();
  });

  test("switches camera -> screen -> camera mid-recording while reusing single display stream and renders full-width centered preview", async ({
    page,
  }) => {
    await setupMockEnvironment(page, {
      seedConfig: {
        enableVideoCapture: true,
        videoCaptureSource: "camera",
        audioRouting: "speaker-only",
      },
    });
    await page.goto("/");

    await page.getByRole("button", { name: "+ New Session" }).click();
    await page.getByRole("button", { name: /🎙️ Start Recording/i }).click();
    await expect(page.getByText("Live Video")).toBeVisible();
    await expect(page.getByText("Camera", { exact: true })).toBeVisible();

    // Shared display stream (real video track) + camera stream
    let calls = await page.evaluate(() => ({
      camera: (window as any).__cameraMediaCalls,
      display: (window as any).__displayMediaCalls,
    }));
    expect(calls).toEqual({ camera: 1, display: 1 });

    // Live video preview container spans full container width and is centered
    const previewMetrics = await page.evaluate(() => {
      const video = document.querySelector("video") as HTMLVideoElement | null;
      const box = video?.parentElement;
      const bar = box?.parentElement;
      if (!box || !bar) return null;
      const boxRect = box.getBoundingClientRect();
      const barStyle = window.getComputedStyle(bar);
      const barRect = bar.getBoundingClientRect();
      const innerWidth =
        barRect.width -
        parseFloat(barStyle.paddingLeft) -
        parseFloat(barStyle.paddingRight);
      const barCenter = barRect.left + barRect.width / 2;
      const boxCenter = boxRect.left + boxRect.width / 2;
      return {
        ratio: boxRect.width / innerWidth,
        centerDelta: Math.abs(barCenter - boxCenter),
        maxWidth: window.getComputedStyle(box).maxWidth,
      };
    });
    expect(previewMetrics).not.toBeNull();
    expect(previewMetrics!.maxWidth).toBe("none");
    expect(previewMetrics!.ratio).toBeGreaterThan(0.95);
    expect(previewMetrics!.centerDelta).toBeLessThan(2);

    // Switch camera -> screen mid-recording: must reuse audioCapture's single display stream
    await page.locator('button[title="Open Settings"]').click();
    await page
      .locator('select[name="videoCaptureSource"]')
      .selectOption("screen");
    await page.getByRole("button", { name: "Save", exact: true }).click();

    await expect(page.getByText("Screen", { exact: true })).toBeVisible();
    expect(
      await page.evaluate(() => (window as any).__displayMediaCalls),
    ).toBe(1);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const video = document.querySelector(
            "video",
          ) as HTMLVideoElement | null;
          return video?.videoWidth ?? 0;
        }),
      )
      .toBeGreaterThanOrEqual(160);

    // Switch screen -> camera mid-recording: preview attaches fresh live stream
    await page.locator('button[title="Open Settings"]').click();
    await page
      .locator('select[name="videoCaptureSource"]')
      .selectOption("camera");
    await page.getByRole("button", { name: "Save", exact: true }).click();

    await expect(page.getByText("Camera", { exact: true })).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => (window as any).__cameraMediaCalls))
      .toBe(2);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const video = document.querySelector(
            "video",
          ) as HTMLVideoElement | null;
          return {
            hasSrc: Boolean(video?.srcObject),
            width: video?.videoWidth ?? 0,
          };
        }),
      )
      .toEqual({ hasSrc: true, width: 320 });

    calls = await page.evaluate(() => ({
      camera: (window as any).__cameraMediaCalls,
      display: (window as any).__displayMediaCalls,
    }));
    expect(calls).toEqual({ camera: 2, display: 1 });

    await page.getByRole("button", { name: /⏹️ Stop Recording/i }).click();
  });

  test("lists specific cameras in Video Capture Source and switches camera device mid-recording", async ({
    page,
  }) => {
    await setupMockEnvironment(page, {
      seedConfig: {
        enableVideoCapture: true,
        videoCaptureSource: "camera:cam-1",
        audioRouting: "mic-only",
      },
      cameras: [
        { deviceId: "cam-1", label: "Built-in Camera" },
        { deviceId: "cam-2", label: "USB Webcam" },
      ],
    });
    await page.goto("/");

    await page.getByRole("button", { name: "+ New Session" }).click();
    await page.getByRole("button", { name: /🎙️ Start Recording/i }).click();
    await expect(page.getByText("Live Video")).toBeVisible();
    await expect(page.getByText("Camera", { exact: true })).toBeVisible();

    expect(
      await page.evaluate(() => (window as any).__cameraDeviceRequests),
    ).toEqual([{ exact: "cam-1" }]);

    // Open settings mid-recording -> both cameras are listed in Video Capture Source
    await page.locator('button[title="Open Settings"]').click();
    const sourceSelect = page.locator('select[name="videoCaptureSource"]');
    await expect(sourceSelect).toHaveValue("camera:cam-1");
    await expect(
      sourceSelect.locator('option[value="camera:cam-1"]'),
    ).toHaveText("Camera: Built-in Camera");
    await expect(
      sourceSelect.locator('option[value="camera:cam-2"]'),
    ).toHaveText("Camera: USB Webcam");

    // Switch to USB Webcam mid-recording
    await sourceSelect.selectOption("camera:cam-2");
    await page.getByRole("button", { name: "Save", exact: true }).click();

    await expect
      .poll(() =>
        page.evaluate(() => (window as any).__cameraDeviceRequests),
      )
      .toEqual([{ exact: "cam-1" }, { exact: "cam-2" }]);
    await expect(page.getByText("Camera", { exact: true })).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(() => {
          const video = document.querySelector(
            "video",
          ) as HTMLVideoElement | null;
          return {
            hasSrc: Boolean(video?.srcObject),
            width: video?.videoWidth ?? 0,
          };
        }),
      )
      .toEqual({ hasSrc: true, width: 320 });

    await expect
      .poll(() =>
        page.evaluate(
          () =>
            JSON.parse(localStorage.getItem("transcribee:config") || "{}")
              .videoCaptureSource,
        ),
      )
      .toBe("camera:cam-2");

    await page.getByRole("button", { name: /⏹️ Stop Recording/i }).click();
  });

  test("centers playback controls, avoids auto-scroll while video is in view, and layers fullscreen controls cleanly", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 700 });
    await setupMockEnvironment(page, { seedConfig: true });
    await page.goto("/");

    const transcripts = Array.from({ length: 14 }, (_, i) => ({
      id: `pf-${i + 1}`,
      sessionId: "sess-fs-play",
      speakerId: String((i % 2) + 1),
      text: `Fullscreen playback line ${i + 1}`,
      isFinal: true,
      startTimestamp: i * 1000,
      endTimestamp: (i + 1) * 1000,
      duration: 1000,
      language: "en",
    }));

    await seedDatabase(page, {
      sessions: [
        {
          id: "sess-fs-play",
          createdAt: "2026-01-01T10:00:00.000Z",
          title: "Fullscreen Playback Demo",
        },
      ],
      transcripts,
      audioChunks: [
        {
          sessionId: "sess-fs-play",
          startTimestamp: 0,
          sampleLength: 224000, // 14s
        },
      ],
      videoChunks: [
        {
          sessionId: "sess-fs-play",
          segmentId: "seg-fs",
          startTimestamp: 0,
          endTimestamp: 14000,
        },
      ],
    });
    await page.reload();

    await page.getByText("Fullscreen Playback Demo").click();
    await page
      .locator("div.hidden.lg\\:flex")
      .getByRole("button", { name: /🔊 Playback/i })
      .click();

    const videoEl = page.locator("video");
    await expect(videoEl).toHaveAttribute("src", /^blob:/);

    // Controls row is horizontally centered inside the controls card
    const controlsCenterDelta = await page.evaluate(() => {
      const timeline = document.querySelector(
        'input[aria-label="Playback timeline"]',
      );
      const card = timeline?.parentElement?.parentElement;
      const row = card?.children[1] as HTMLElement | undefined;
      if (!card || !row) return 999;
      return Math.abs(
        card.getBoundingClientRect().left +
          card.getBoundingClientRect().width / 2 -
          (row.getBoundingClientRect().left +
            row.getBoundingClientRect().width / 2),
      );
    });
    expect(controlsCenterDelta).toBeLessThan(2);

    // Start playback and seek to a lower transcript while keeping scrollTop at 0 (video in view)
    await page.evaluate(() => {
      const audio = document.querySelector("audio") as HTMLAudioElement | null;
      if (!audio) return;
      audio.currentTime = 12;
      audio.dispatchEvent(new Event("timeupdate"));
      audio.dispatchEvent(new Event("play"));
    });
    await page.waitForTimeout(300);

    const scrollTopAfterPlayback = await page.evaluate(() => {
      const audio = document.querySelector("audio");
      const panel = audio?.parentElement;
      return panel ? panel.scrollTop : -1;
    });
    expect(scrollTopAfterPlayback).toBe(0);

    // Enter fullscreen on video container
    await page.locator('button[title="Fullscreen"]').click();
    const fsControls = page.locator('[aria-label="Fullscreen playback controls"]');
    await expect(fsControls).toBeVisible();

    // Verify z-index layering above <video>
    const zIndexes = await page.evaluate(() => {
      const v = document.querySelector("video")!;
      const c = document.querySelector(
        '[aria-label="Fullscreen playback controls"]',
      )!;
      return {
        videoZ: Number(window.getComputedStyle(v).zIndex || 0),
        controlsZ: Number(window.getComputedStyle(c).zIndex || 0),
      };
    });
    expect(zIndexes.controlsZ).toBeGreaterThan(zIndexes.videoZ);

    // Hovering fullscreen controls keeps them visible past the 3s auto-hide timeout
    await fsControls.hover();
    await page.waitForTimeout(3200);
    await expect(fsControls).toBeVisible();

    // Moving pointer off controls onto the video allows auto-hide to unmount them
    const videoBox = await videoEl.boundingBox();
    expect(videoBox).not.toBeNull();
    await page.mouse.move(
      videoBox!.x + videoBox!.width / 2,
      videoBox!.y + videoBox!.height / 3,
    );
    await expect(fsControls).toHaveCount(0, { timeout: 5000 });

    // Moving pointer again brings fullscreen controls back
    await page.mouse.move(
      videoBox!.x + videoBox!.width / 2 + 20,
      videoBox!.y + videoBox!.height / 3 + 10,
    );
    await expect(fsControls).toBeVisible();

    // Exit fullscreen cleanly
    await fsControls.getByRole("button", { name: /Exit/i }).click();
    await expect(fsControls).toHaveCount(0);
  });

  test("only attaches video frame thumbnails to transcript blocks inside a video range", async ({
    page,
  }) => {
    await setupMockEnvironment(page, { seedConfig: true });
    await page.goto("/");

    await seedDatabase(page, {
      sessions: [
        {
          id: "sess-range-check",
          createdAt: "2026-01-01T10:00:00.000Z",
          title: "Range Check Session",
        },
      ],
      transcripts: [
        {
          id: "tr-before",
          sessionId: "sess-range-check",
          speakerId: "1",
          text: "Before video starts",
          isFinal: true,
          startTimestamp: 0,
          endTimestamp: 2000,
          duration: 2000,
          language: "en",
        },
        {
          id: "tr-during",
          sessionId: "sess-range-check",
          speakerId: "1",
          text: "During video capture",
          isFinal: true,
          startTimestamp: 10000,
          endTimestamp: 12000,
          duration: 2000,
          language: "en",
        },
        {
          id: "tr-after",
          sessionId: "sess-range-check",
          speakerId: "1",
          text: "After video ended",
          isFinal: true,
          startTimestamp: 20000,
          endTimestamp: 22000,
          duration: 2000,
          language: "en",
        },
      ],
      videoChunks: [
        {
          sessionId: "sess-range-check",
          segmentId: "seg-only",
          startTimestamp: 9000,
          endTimestamp: 14000,
        },
      ],
      videoFrames: [
        {
          id: "vf-during",
          sessionId: "sess-range-check",
          timestamp: 10000,
          dataUrl: TINY_JPEG_DATA_URL,
          width: 320,
          height: 180,
        },
      ],
    });
    await page.reload();

    await page.getByText("Range Check Session").click();

    await expect(
      page.locator("#transcript-card-tr-before button[aria-label^='View video moment']"),
    ).toHaveCount(0);
    await expect(
      page.locator("#transcript-card-tr-during button[aria-label^='View video moment']"),
    ).toHaveCount(1);
    await expect(
      page.locator("#transcript-card-tr-after button[aria-label^='View video moment']"),
    ).toHaveCount(0);
  });

  test("supports Show/Hide toggle, removes redundant export/compact, and scrolls fully to bottom transcript in Playback", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 650 });
    await setupMockEnvironment(page, { seedConfig: true });
    await page.goto("/");

    const manyTranscripts = Array.from({ length: 12 }, (_, i) => ({
      id: `tv-${i + 1}`,
      sessionId: "sess-video-play",
      speakerId: String((i % 2) + 1),
      text: i === 1 ? "Audio only discussion gap" : `Playback transcript line ${i + 1}`,
      isFinal: true,
      startTimestamp: i * 1000,
      endTimestamp: (i + 1) * 1000,
      duration: 1000,
      language: "en",
    }));

    await seedDatabase(page, {
      sessions: [
        {
          id: "sess-video-play",
          createdAt: "2026-01-01T10:00:00.000Z",
          title: "Video Playback Demo",
        },
      ],
      transcripts: manyTranscripts,
      audioChunks: [
        {
          sessionId: "sess-video-play",
          startTimestamp: 0,
          sampleLength: 192000, // 12s
        },
      ],
      videoChunks: [
        {
          sessionId: "sess-video-play",
          segmentId: "seg-1",
          startTimestamp: 0,
          endTimestamp: 900,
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
          timestamp: 500,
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

    // No compact/theater buttons and no .webm export button in Playback
    await expect(page.getByRole("button", { name: "compact", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "theater", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /\.webm/i })).toHaveCount(0);

    // Captions overlay toggle
    await expect(page.getByText("S1:")).toBeVisible();
    await page.getByRole("button", { name: "CC" }).click();
    await expect(page.getByText("S1:")).toBeHidden();
    await page.getByRole("button", { name: "CC" }).click();

    // Show / Hide video switch (CC hides when video is hidden)
    await page.getByRole("button", { name: "Hide", exact: true }).click();
    await expect(videoEl).toHaveCount(0);
    await expect(page.getByRole("button", { name: "CC" })).toHaveCount(0);
    await page.getByRole("button", { name: "Show", exact: true }).click();
    await expect(videoEl).toBeVisible();
    await expect(page.getByRole("button", { name: "CC" })).toBeVisible();

    // Speed change syncs to <video>
    await page.getByRole("button", { name: "1.5x" }).click();
    const videoRate = await videoEl.evaluate(
      (el: HTMLVideoElement) => el.playbackRate,
    );
    expect(videoRate).toBe(1.5);

    // Scroll all the way to the very last transcript card on a short 650px viewport
    const lastCard = page.locator("#transcript-card-tv-12");
    await lastCard.scrollIntoViewIfNeeded();
    await expect(lastCard).toBeInViewport();

    // Gap overlay when seeking to transcript outside video range
    await page.locator("#transcript-card-tv-2").scrollIntoViewIfNeeded();
    await page.locator("#transcript-card-tv-2").click();
    await expect(page.getByText(/No video at/i)).toBeVisible();
    await page.getByRole("button", { name: /Jump to video/i }).click();
    await expect(videoEl).toHaveAttribute("src", /^blob:/);
  });

  test("renders Video Context in its own section separate from Token Load, supports clipboard image paste, and sends multimodal inlineData", async ({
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

    // Video Context section is NOT inside Token Load header, it lives in its own section
    const tokenHeader = page.locator("div.border-b", { hasText: "Token Load" }).first();
    await expect(
      tokenHeader.getByText(/Video Context/i),
    ).toHaveCount(0);
    const videoContextSection = page.locator('[aria-label="Video context"]');
    const ratioInput = videoContextSection.getByLabel(
      "Video context frame ratio",
    );
    await expect(videoContextSection).toBeVisible();
    await expect(videoContextSection).toContainText("1 frame");
    await expect(ratioInput).toHaveValue("25");

    // Preset dropdown shows all options regardless of current value
    await videoContextSection
      .getByRole("button", { name: "Toggle ratio presets" })
      .click();
    const presetList = videoContextSection.getByRole("listbox", {
      name: "Video context frame ratio presets",
    });
    await expect(presetList).toBeVisible();
    for (const label of ["Off (0%)", "10%", "25%", "50%", "75%", "All (100%)"]) {
      await expect(presetList.getByRole("option", { name: label })).toBeVisible();
    }
    await presetList.getByRole("option", { name: "All (100%)" }).click();
    await expect(ratioInput).toHaveValue("100");
    await expect(presetList).toBeHidden();

    // 1. Send with Video Context ON -> request includes inlineData + [Video frame at ...]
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
        (p: any) =>
          typeof p.text === "string" && p.text.includes("[Video frame at"),
      ),
    ).toBe(true);
    await expect(page.getByTitle("1 video context frame attached")).toBeVisible();

    // 2. Set Video Context ratio to 0% -> paste image from clipboard -> sends pasted image!
    await ratioInput.fill("0");
    await expect(videoContextSection).toContainText("Off");

    const input = page.getByPlaceholder("Type your question...");
    await input.evaluate((el) => {
      const byteString = atob(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
      );
      const bytes = new Uint8Array(byteString.length);
      for (let i = 0; i < byteString.length; i++) {
        bytes[i] = byteString.charCodeAt(i);
      }
      const file = new File([bytes], "clipboard.png", { type: "image/png" });
      const dt = new DataTransfer();
      dt.items.add(file);
      const pasteEvent = new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      });
      el.dispatchEvent(pasteEvent);
    });

    await expect(page.locator('img[alt="Pasted attachment"]')).toBeVisible();
    await input.fill("Describe this pasted image");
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
    expect(
      secondReqParts.some(
        (p: any) => p.inlineData?.mimeType === "image/png" && p.inlineData?.data,
      ),
    ).toBe(true);
    await expect(page.locator('img[alt="Attached image 1"]')).toBeVisible();

    // 3. Pin frame from Lightbox via "Ask AI" even while global Video Context is OFF
    await page.getByRole("button", { name: /Video moment at/i }).click();
    const dialog = page.getByRole("dialog", { name: "Video frame preview" });
    await dialog.getByRole("button", { name: /🤖 Ask AI/i }).click();

    await expect(page.getByText(/Pinned frame @/i)).toBeVisible();
    await page
      .getByPlaceholder("Type your question...")
      .fill("Explain this pinned frame");
    await page.getByRole("button", { name: "Send" }).click();

    await expect
      .poll(() =>
        page.evaluate(() => (window as any).__geminiRequests?.length ?? 0),
      )
      .toBe(3);

    const thirdReqContents = await page.evaluate(() => {
      const req = (window as any).__geminiRequests?.[2];
      return req?.contents ?? [];
    });
    const thirdReqParts = thirdReqContents.flatMap((c: any) => c.parts ?? []);
    const lastTurnParts =
      thirdReqContents[thirdReqContents.length - 1]?.parts ?? [];
    const earlierTurnParts = thirdReqContents
      .slice(0, -1)
      .flatMap((c: any) => c.parts ?? []);
    expect(
      lastTurnParts.some((p: any) => p.inlineData?.mimeType === "image/jpeg"),
    ).toBe(true);
    // Earlier pasted image from turn 2 is carried forward in chat history
    expect(
      earlierTurnParts.some(
        (p: any) => p.inlineData?.mimeType === "image/png" && p.inlineData?.data,
      ),
    ).toBe(true);
    expect(
      thirdReqParts.some((p: any) => p.inlineData?.mimeType === "image/jpeg"),
    ).toBe(true);
    await expect(page.getByText(/Pinned frame @/i)).toBeHidden();
    // Both the pasted image (msg 2) and pinned frame (msg 3) render thumbnails in their bubbles
    await expect(page.locator('img[alt="Attached image 1"]')).toHaveCount(2);
    // Only msg 1 had an extra video context frame badge
    await expect(page.getByTitle("1 video context frame attached")).toHaveCount(
      1,
    );

    // Attached image stays contained inside its chat bubble even at narrow width and opens a preview modal on click
    const pinnedThumb = page.locator('img[alt="Attached image 1"]').last();
    const overflowsBubble = await pinnedThumb.evaluate((img) => {
      const bubble = img.closest("div.rounded-2xl");
      if (!bubble) return true;
      return (
        img.getBoundingClientRect().right >
        bubble.getBoundingClientRect().right + 1
      );
    });
    expect(overflowsBubble).toBe(false);

    await page
      .getByRole("button", { name: "Preview attached image 1" })
      .last()
      .click();
    const chatImgDialog = page.getByRole("dialog", {
      name: "Chat image preview",
    });
    await expect(chatImgDialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(chatImgDialog).toBeHidden();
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
    await page
      .locator("div.hidden.lg\\:flex")
      .getByRole("button", { name: /📥 Export/i })
      .click();
    await page.getByRole("button", { name: /Export Video \(\.webm\)/i }).click();
    await expect
      .poll(() => alertMsg)
      .toBe("No video recorded for this session yet.");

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

    const row = page
      .locator("div", { hasText: "Delete Video Session" })
      .filter({ has: page.locator('button[title="Delete session"]') })
      .last();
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

  test("exports multi-part video either stitched as one WebM (with/without subtitles) or as separate parts", async ({
    page,
  }) => {
    await setupMockEnvironment(page, {
      seedConfig: {
        enableVideoCapture: true,
        videoCaptureSource: "screen",
        audioRouting: "mic-only",
      },
    });
    await page.goto("/");

    await page.getByRole("button", { name: "+ New Session" }).click();
    await page.getByRole("button", { name: /🎙️ Start Recording/i }).click();
    await expect(page.getByText("GOOD", { exact: true })).toBeVisible();
    await expect(page.getByText("Live Video")).toBeVisible();
    await page.waitForTimeout(400);

    // Stop and restart video mid-recording to produce 2 real WebM parts
    await page.getByRole("button", { name: /Stop Video/i }).click();
    await expect(page.getByText("Live Video")).toBeHidden();
    await page.waitForTimeout(200);
    await page.getByRole("button", { name: /Start Video/i }).click();
    await expect(page.getByText("Live Video")).toBeVisible();
    await page.waitForTimeout(400);
    await page.getByRole("button", { name: /⏹️ Stop Recording/i }).click();
    await expect(
      page.getByRole("button", { name: /🎙️ Start Recording/i }),
    ).toBeVisible();

    await page
      .locator("div.hidden.lg\\:flex")
      .getByRole("button", { name: /📥 Export/i })
      .click();

    await expect(page.getByText(/2 video parts recorded/i)).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Stitch as One", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
    await expect(
      page.getByRole("button", { name: "With Subtitles", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");

    // 1. Default: Stitch as One with subtitles -> single -subtitled.webm file containing D_WEBVTT/SUBTITLES
    const stitchedSubPromise = page.waitForEvent("download");
    await page
      .getByRole("button", { name: /Export Video \+ Subtitles \(\.webm\)/i })
      .click();
    const stitchedSubDownload = await stitchedSubPromise;
    expect(stitchedSubDownload.suggestedFilename()).toMatch(
      /-subtitled\.webm$/,
    );
    expect(stitchedSubDownload.suggestedFilename()).not.toContain("-part-");
    const stitchedSubPath = await stitchedSubDownload.path();
    const stitchedSubBuf = fs.readFileSync(stitchedSubPath!);
    const stitchedSubText = stitchedSubBuf.toString("latin1");
    expect(stitchedSubText).toContain("D_WEBVTT/SUBTITLES");
    expect(stitchedSubText).toContain("Speaker 1: Hello world");

    // 2. Stitch as One without subtitles -> single .webm file
    await page
      .getByRole("button", { name: "Without Subtitles", exact: true })
      .click();
    const stitchedDownloadPromise = page.waitForEvent("download");
    await page
      .getByRole("button", { name: "Export Video (.webm)", exact: false })
      .click();
    const stitchedDownload = await stitchedDownloadPromise;
    expect(stitchedDownload.suggestedFilename()).toMatch(/\.webm$/);
    expect(stitchedDownload.suggestedFilename()).not.toContain("-part-");
    const stitchedPath = await stitchedDownload.path();
    const stitchedBuf = fs.readFileSync(stitchedPath!);
    expect(stitchedBuf[0]).toBe(0x1a);
    expect(stitchedBuf[1]).toBe(0x45);
    expect(stitchedBuf[2]).toBe(0xdf);
    expect(stitchedBuf[3]).toBe(0xa3);
    expect(stitchedBuf.toString("latin1")).not.toContain("D_WEBVTT/SUBTITLES");

    // 3. Separate Parts -> triggers 2 downloads (-part-1 and -part-2)
    await page
      .getByRole("button", { name: "Separate Parts", exact: true })
      .click();
    const downloads: string[] = [];
    const onDownload = (d: { suggestedFilename: () => string }) => {
      downloads.push(d.suggestedFilename());
    };
    page.on("download", onDownload);
    await page
      .getByRole("button", { name: "Export Video (.webm)", exact: false })
      .click();
    await expect.poll(() => downloads.length, { timeout: 5000 }).toBe(2);
    page.off("download", onDownload);
    expect(downloads.some((name) => name.includes("-part-1.webm"))).toBe(true);
    expect(downloads.some((name) => name.includes("-part-2.webm"))).toBe(true);
  });

  test("preserves leading, middle, and trailing gaps in stitched WebM export matching transcript duration", async ({
    page,
  }) => {
    await setupMockEnvironment(page, { seedConfig: true });
    await page.goto("/");

    // Record two real short WebM blobs via canvas MediaRecorder inside the browser
    const parts = await page.evaluate(async () => {
      const makePart = async (label: string, color: string) => {
        const canvas = document.createElement("canvas");
        canvas.width = 320;
        canvas.height = 180;
        const ctx = canvas.getContext("2d")!;
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 320, 180);
        ctx.fillStyle = "#fff";
        ctx.font = "bold 20px sans-serif";
        ctx.fillText(label, 20, 96);

        const stream = canvas.captureStream(10);
        const mimeType = MediaRecorder.isTypeSupported("video/webm;codecs=vp9")
          ? "video/webm;codecs=vp9"
          : "video/webm;codecs=vp8";
        const recorder = new MediaRecorder(stream, { mimeType });
        const chunks: Blob[] = [];
        recorder.ondataavailable = (e) => {
          if (e.data.size > 0) chunks.push(e.data);
        };
        const stopped = new Promise<void>((res) => {
          recorder.onstop = () => res();
        });
        recorder.start();
        await new Promise((r) => setTimeout(r, 400));
        recorder.stop();
        await stopped;
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(chunks, { type: mimeType });
        const bytes = Array.from(new Uint8Array(await blob.arrayBuffer()));
        return { mimeType, bytes };
      };
      return [
        await makePart("Part 1", "#1d4ed8"),
        await makePart("Part 2", "#047857"),
      ];
    });

    await seedDatabase(page, {
      sessions: [
        {
          id: "sess-stitch-gaps",
          createdAt: "2026-01-01T10:00:00.000Z",
          title: "Stitch Gaps Demo",
        },
      ],
      transcripts: [
        {
          id: "sg-lead",
          sessionId: "sess-stitch-gaps",
          speakerId: "1",
          text: "Leading gap speech",
          isFinal: true,
          startTimestamp: 200,
          endTimestamp: 1500,
          duration: 1300,
          language: "en",
        },
        {
          id: "sg-p1",
          sessionId: "sess-stitch-gaps",
          speakerId: "1",
          text: "During part one",
          isFinal: true,
          startTimestamp: 2100,
          endTimestamp: 2400,
          duration: 300,
          language: "en",
        },
        {
          id: "sg-mid",
          sessionId: "sess-stitch-gaps",
          speakerId: "2",
          text: "Middle gap speech",
          isFinal: true,
          startTimestamp: 4000,
          endTimestamp: 5500,
          duration: 1500,
          language: "en",
        },
        {
          id: "sg-p2",
          sessionId: "sess-stitch-gaps",
          speakerId: "2",
          text: "During part two",
          isFinal: true,
          startTimestamp: 6100,
          endTimestamp: 6400,
          duration: 300,
          language: "en",
        },
        {
          id: "sg-tail",
          sessionId: "sess-stitch-gaps",
          speakerId: "1",
          text: "Trailing gap speech",
          isFinal: true,
          startTimestamp: 8500,
          endTimestamp: 10000,
          duration: 1500,
          language: "en",
        },
      ],
      videoChunks: [
        {
          sessionId: "sess-stitch-gaps",
          segmentId: "seg-g1",
          startTimestamp: 2000,
          endTimestamp: 2500,
          mimeType: parts[0].mimeType,
          bytes: parts[0].bytes,
        },
        {
          sessionId: "sess-stitch-gaps",
          segmentId: "seg-g2",
          startTimestamp: 6000,
          endTimestamp: 6500,
          mimeType: parts[1].mimeType,
          bytes: parts[1].bytes,
        },
      ],
    });
    await page.reload();

    await page.getByText("Stitch Gaps Demo").click();
    await page
      .locator("div.hidden.lg\\:flex")
      .getByRole("button", { name: /📥 Export/i })
      .click();

    await expect(page.getByText(/2 video parts recorded/i)).toBeVisible();
    const downloadPromise = page.waitForEvent("download");
    await page
      .getByRole("button", { name: /Export Video \+ Subtitles \(\.webm\)/i })
      .click();
    const download = await downloadPromise;
    const outPath = await download.path();
    const buf = fs.readFileSync(outPath!);

    // Verify all transcripts (including leading, middle, and trailing gap lines) are embedded
    const text = buf.toString("latin1");
    expect(text).toContain("Leading gap speech");
    expect(text).toContain("During part one");
    expect(text).toContain("Middle gap speech");
    expect(text).toContain("During part two");
    expect(text).toContain("Trailing gap speech");

    // Verify EBML Info.Duration == 10000ms (matching transcript duration)
    let durationMs: number | null = null;
    for (let i = 0; i < buf.length - 11; i++) {
      if (buf[i] === 0x44 && buf[i + 1] === 0x89 && buf[i + 2] === 0x88) {
        durationMs = buf.readDoubleBE(i + 3);
        break;
      }
    }
    expect(durationMs).toBe(10000);

    // Verify Chromium <video> loads the exported WebM and reports ~10s duration
    const base64 = buf.toString("base64");
    const videoMeta = await page.evaluate(async (b64) => {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const blob = new Blob([bytes], { type: "video/webm" });
      const url = URL.createObjectURL(blob);
      const v = document.createElement("video");
      v.muted = true;
      v.preload = "metadata";
      const loaded = await new Promise<{ duration: number; width: number; height: number; error: string | null }>(
        (resolve) => {
          const timer = setTimeout(
            () => resolve({ duration: v.duration, width: v.videoWidth, height: v.videoHeight, error: "timeout" }),
            5000,
          );
          v.onloadedmetadata = () => {
            clearTimeout(timer);
            resolve({ duration: v.duration, width: v.videoWidth, height: v.videoHeight, error: null });
          };
          v.onerror = () => {
            clearTimeout(timer);
            resolve({ duration: v.duration, width: v.videoWidth, height: v.videoHeight, error: v.error?.message || "media error" });
          };
          v.src = url;
        },
      );
      URL.revokeObjectURL(url);
      return loaded;
    }, base64);
    expect(videoMeta.error).toBeNull();
    expect(videoMeta.duration).toBeGreaterThanOrEqual(9.5);
    expect(videoMeta.duration).toBeLessThanOrEqual(10.5);
  });

  test("keeps the same video element mounted for PiP across video parts and gaps while syncing src and currentTime", async ({
    page,
  }) => {
    await setupMockEnvironment(page, { seedConfig: true });
    await page.goto("/");

    await seedDatabase(page, {
      sessions: [
        {
          id: "sess-pip-parts",
          createdAt: "2026-01-01T10:00:00.000Z",
          title: "PiP Multi Part Demo",
        },
      ],
      audioChunks: [
        {
          sessionId: "sess-pip-parts",
          startTimestamp: 0,
          sampleLength: 160000, // 10s at 16kHz
        },
      ],
      videoChunks: [
        {
          sessionId: "sess-pip-parts",
          segmentId: "seg-p1",
          startTimestamp: 0,
          endTimestamp: 3000,
          bytes: [0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01],
        },
        {
          sessionId: "sess-pip-parts",
          segmentId: "seg-p2",
          startTimestamp: 6000,
          endTimestamp: 9000,
          bytes: [0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x02],
        },
      ],
    });
    await page.reload();

    await page.getByText("PiP Multi Part Demo").click();
    await page
      .locator("div.hidden.lg\\:flex")
      .getByRole("button", { name: /🔊 Playback/i })
      .click();

    const videoEl = page.locator("video");
    await expect(videoEl).toHaveAttribute("src", /^blob:/);

    const part1Src = await page.evaluate(() => {
      const video = document.querySelector("video") as HTMLVideoElement;
      (window as any).__pipVideoNode = video;
      return video.getAttribute("src");
    });

    const seekAudio = async (sec: number) => {
      await page.evaluate((t) => {
        const audio = document.querySelector("audio") as HTMLAudioElement;
        audio.currentTime = t;
        audio.dispatchEvent(new Event("timeupdate"));
      }, sec);
    };

    // Part 1 (1s)
    await seekAudio(1);
    await expect(page.getByText("Part 1/2")).toBeVisible();

    // Gap (4.5s) -> video stays mounted (same DOM node) with gap overlay visible
    await seekAudio(4.5);
    await expect(page.getByText(/No video at/i)).toBeVisible();
    const stillSameInGap = await page.evaluate(
      () => document.querySelector("video") === (window as any).__pipVideoNode,
    );
    expect(stillSameInGap).toBe(true);

    // Part 2 (7.5s) -> same DOM node, src switched to Part 2 blob URL
    await seekAudio(7.5);
    await expect(page.getByText("Part 2/2")).toBeVisible();
    const part2State = await page.evaluate(() => {
      const video = document.querySelector("video") as HTMLVideoElement;
      return {
        sameNode: video === (window as any).__pipVideoNode,
        src: video.getAttribute("src"),
      };
    });
    expect(part2State.sameNode).toBe(true);
    expect(part2State.src).toMatch(/^blob:/);
    expect(part2State.src).not.toBe(part1Src);

    // Back to Part 1 (2s) -> same DOM node, src switched back to Part 1 blob URL
    await seekAudio(2);
    await expect(page.getByText("Part 1/2")).toBeVisible();
    const backToPart1 = await page.evaluate(() => {
      const video = document.querySelector("video") as HTMLVideoElement;
      return {
        sameNode: video === (window as any).__pipVideoNode,
        src: video.getAttribute("src"),
      };
    });
    expect(backToPart1.sameNode).toBe(true);
    expect(backToPart1.src).toBe(part1Src);
  });

  test("auto-hides and reveals fullscreen playback controls on mouse movement even while paused", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 700 });
    await setupMockEnvironment(page, { seedConfig: true });
    await page.goto("/");

    await seedDatabase(page, {
      sessions: [
        {
          id: "sess-fs-paused",
          createdAt: "2026-01-01T10:00:00.000Z",
          title: "Fullscreen Paused Demo",
        },
      ],
      audioChunks: [
        {
          sessionId: "sess-fs-paused",
          startTimestamp: 0,
          sampleLength: 160000,
        },
      ],
      videoChunks: [
        {
          sessionId: "sess-fs-paused",
          segmentId: "seg-fs-p",
          startTimestamp: 0,
          endTimestamp: 10000,
        },
      ],
    });
    await page.reload();

    await page.getByText("Fullscreen Paused Demo").click();
    await page
      .locator("div.hidden.lg\\:flex")
      .getByRole("button", { name: /🔊 Playback/i })
      .click();

    const videoEl = page.locator("video");
    await expect(videoEl).toHaveAttribute("src", /^blob:/);

    await page.locator('button[title="Fullscreen"]').click();
    const fsControls = page.locator('[aria-label="Fullscreen playback controls"]');
    await expect(fsControls).toBeVisible();

    const videoBox = await videoEl.boundingBox();
    expect(videoBox).not.toBeNull();
    await page.mouse.move(
      videoBox!.x + videoBox!.width / 2,
      videoBox!.y + videoBox!.height / 3,
    );

    // Controls hide after inactivity even though playback is paused
    await expect(fsControls).toHaveCount(0, { timeout: 5000 });

    // Moving the mouse brings fullscreen controls back
    await page.mouse.move(
      videoBox!.x + videoBox!.width / 2 + 25,
      videoBox!.y + videoBox!.height / 3 + 15,
    );
    await expect(fsControls).toBeVisible();
  });

  test("gates auto video moments with configured Decision Model, avoids re-querying rejected frames, and falls back to local rules without Google API key", async ({
    page,
  }) => {
    await setupMockEnvironment(page, {
      seedConfig: {
        enableVideoCapture: true,
        videoCaptureSource: "screen",
        audioRouting: "mic-only",
        googleApiKey: "decision-test-key",
        decisionModel: "gemini-decision-2",
      },
    });
    await page.goto("/");

    // Configure decision model in Settings drawer before recording
    await page.locator('button[title="Open Settings"]').click();
    const decisionInput = page.locator('input[name="decisionModel"]');
    await expect(decisionInput).toHaveValue("gemini-decision-2");
    await decisionInput.click();
    await page
      .getByRole("option", { name: "gemini-decision-1", exact: true })
      .click();
    await page.getByRole("button", { name: "Save", exact: true }).click();

    // Script Decision API responses: 1st approved (initial slide), 2nd rejected (noise), 3rd approved (new slide)
    await page.evaluate(() => {
      let callIdx = 0;
      (window as any).__mockDecisionHandler = () => {
        callIdx++;
        if (callIdx === 1) return { isImportant: 0.96, isNew: 0.99 };
        if (callIdx === 2) return { isImportant: 0.08, isNew: 0.9 };
        return { isImportant: 0.94, isNew: 0.92 };
      };
    });

    await page.getByRole("button", { name: "+ New Session" }).click();
    await page.getByRole("button", { name: /🎙️ Start Recording/i }).click();
    await expect(page.getByText("GOOD", { exact: true })).toBeVisible();
    await expect(
      page.getByTestId("video-moment-method-badge"),
    ).toContainText("Online");
    await expect(page.getByText(/Video Moments Fallback:/i)).toHaveCount(0);

    // Initial slide approved via configured gemini-decision-1
    await expect(
      page.getByRole("button", { name: /Video Moments \(1\)/i }),
    ).toBeVisible({ timeout: 5000 });
    await expect
      .poll(() =>
        page.evaluate(() => (window as any).__decisionRequests.length),
      )
      .toBe(1);

    const firstReq = await page.evaluate(
      () => (window as any).__decisionRequests[0],
    );
    expect(firstReq.model).toBe("gemini-decision-1");
    expect(firstReq.apiKey).toBe("decision-test-key");
    expect(firstReq.imageCount).toBe(1);

    // Draw a new screen that Decision API rejects -> stays at 1 moment and does NOT re-call Decision while unchanged
    await page.waitForTimeout(4200);
    await page.evaluate(() => {
      (window as any).__drawMockScreen?.("Loading Spinner", "#1e293b");
    });

    await expect
      .poll(() => page.evaluate(() => (window as any).__decisionRequests.length), {
        timeout: 6000,
      })
      .toBe(2);
    await expect(
      page.getByRole("button", { name: /Video Moments \(1\)/i }),
    ).toBeVisible();

    // Wait past another 3s tick on the same rejected frame -> no duplicate API call
    await page.waitForTimeout(3500);
    expect(
      await page.evaluate(() => (window as any).__decisionRequests.length),
    ).toBe(2);

    // Draw an important new slide -> Decision API approves with previous frame context -> becomes 2 moments
    await page.evaluate(() => {
      (window as any).__drawMockScreen?.("Slide 2: KPIs", "#065f46");
    });
    await expect
      .poll(() => page.evaluate(() => (window as any).__decisionRequests.length), {
        timeout: 6000,
      })
      .toBe(3);
    await expect(
      page.getByRole("button", { name: /Video Moments \(2\)/i }),
    ).toBeVisible({ timeout: 5000 });

    const thirdReq = await page.evaluate(
      () => (window as any).__decisionRequests[2],
    );
    expect(thirdReq.imageCount).toBe(2);

    // Ensure /v1beta/decisions requests never polluted __geminiRequests
    expect(
      await page.evaluate(() => (window as any).__geminiRequests.length),
    ).toBe(0);

    await page.getByRole("button", { name: /⏹️ Stop Recording/i }).click();

    // Fallback check: clear Google API key -> local rule-based auto-capture still works with 0 Decision calls
    const countBeforeFallback = await page.evaluate(
      () => (window as any).__decisionRequests.length,
    );
    await page.locator('button[title="Open Settings"]').click();
    await page.getByPlaceholder("Enter Google AI API Key").fill("");
    await page.getByRole("button", { name: "Save", exact: true }).click();

    await page.getByRole("button", { name: "+ New Session" }).click();
    await page.getByRole("button", { name: /🎙️ Start Recording/i }).click();
    await expect(
      page.getByTestId("video-moment-method-badge"),
    ).toContainText("Offline");
    await expect(page.getByText(/Video Moments Fallback:/i)).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: /Video Moments \(1\)/i }),
    ).toBeVisible({ timeout: 5000 });

    await page.waitForTimeout(4200);
    await page.evaluate(() => {
      (window as any).__drawMockScreen?.("Slide 3: Fallback", "#991b1b");
    });
    await expect(
      page.getByRole("button", { name: /Video Moments \(2\)/i }),
    ).toBeVisible({ timeout: 6000 });

    expect(
      await page.evaluate(() => (window as any).__decisionRequests.length),
    ).toBe(countBeforeFallback);

    await page.getByRole("button", { name: /⏹️ Stop Recording/i }).click();
  });

  test("shows Offline Fallback badge and warning banner on Decision API error and recovers on success", async ({
    page,
  }) => {
    await setupMockEnvironment(page, {
      seedConfig: {
        enableVideoCapture: true,
        videoCaptureSource: "screen",
        audioRouting: "mic-only",
        googleApiKey: "decision-error-key",
        decisionModel: "gemini-decision-2",
      },
    });
    await page.goto("/");

    await page.evaluate(() => {
      let callIdx = 0;
      (window as any).__mockDecisionHandler = () => {
        callIdx++;
        if (callIdx === 1) return { isImportant: 0.96, isNew: 0.99 };
        if (callIdx === 2) return { status: 429 };
        return { isImportant: 0.95, isNew: 0.95 };
      };
    });

    await page.getByRole("button", { name: "+ New Session" }).click();
    await page.getByRole("button", { name: /🎙️ Start Recording/i }).click();

    const badge = page.getByTestId("video-moment-method-badge");
    await expect(badge).toContainText("Online");
    await expect(
      page.getByRole("button", { name: /Video Moments \(1\)/i }),
    ).toBeVisible({ timeout: 5000 });

    // Trigger Decision API 429 failure on next slide -> fallback indicator + banner + capture still succeeds
    await page.waitForTimeout(4200);
    await page.evaluate(() => {
      (window as any).__drawMockScreen?.("Slide 2: Rate Limited", "#7c2d12");
    });

    await expect(badge).toContainText("Offline", { timeout: 6000 });
    await expect(
      page.getByText(
        /Video Moments Fallback:.*gemini-decision-2 failed.*using offline capture\./i,
      ),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: /Video Moments \(2\)/i }),
    ).toBeVisible({ timeout: 6000 });

    // Subsequent slide where Decision API succeeds again -> badge recovers and warning banner clears
    await page.waitForTimeout(4200);
    await page.evaluate(() => {
      (window as any).__drawMockScreen?.("Slide 3: Recovered", "#065f46");
    });

    await expect(badge).toContainText("Online", { timeout: 8000 });
    await expect(page.getByText(/Video Moments Fallback:/i)).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: /Video Moments \(3\)/i }),
    ).toBeVisible({ timeout: 6000 });

    await page.getByRole("button", { name: /⏹️ Stop Recording/i }).click();
  });

  test("respects explicit video moments method selections (offline and online)", async ({
    page,
  }) => {
    await setupMockEnvironment(page, {
      seedConfig: {
        enableVideoCapture: true,
        videoCaptureSource: "screen",
        audioRouting: "mic-only",
        googleApiKey: "decision-mode-key",
        decisionModel: "gemini-decision-2",
        videoMomentsMethod: "offline",
      },
    });
    await page.goto("/");

    // Offline skips Decision API even when Google API key is configured
    await page.getByRole("button", { name: "+ New Session" }).click();
    await page.getByRole("button", { name: /🎙️ Start Recording/i }).click();

    const badge = page.getByTestId("video-moment-method-badge");
    await expect(badge).toContainText("Offline");
    await expect(
      page.getByRole("button", { name: /Video Moments \(1\)/i }),
    ).toBeVisible({ timeout: 5000 });
    expect(
      await page.evaluate(() => (window as any).__decisionRequests.length),
    ).toBe(0);

    // Switch live to Online where the API errors -> no offline fallback capture
    await page.evaluate(() => {
      (window as any).__mockDecisionHandler = () => ({ status: 500 });
    });
    await page.locator('button[title="Open Settings"]').click();
    await page
      .locator('select[name="videoMomentsMethod"]')
      .selectOption("online");
    await page.getByRole("button", { name: "Save", exact: true }).click();

    await expect(badge).toContainText("Online");
    await page.waitForTimeout(4200);
    await page.evaluate(() => {
      (window as any).__drawMockScreen?.("Slide 2: Online Only Error", "#1e3a8a");
    });

    await expect
      .poll(() =>
        page.evaluate(() => (window as any).__decisionRequests.length),
      )
      .toBeGreaterThanOrEqual(1);
    await expect(
      page.getByText(
        /Video Moments Error:.*gemini-decision-2 failed.*auto-capture skipped\./i,
      ),
    ).toBeVisible({ timeout: 6000 });
    await expect(
      page.getByRole("button", { name: /Video Moments \(1\)/i }),
    ).toBeVisible();

    const countAfterError = await page.evaluate(
      () => (window as any).__decisionRequests.length,
    );
    expect(countAfterError).toBeGreaterThanOrEqual(1);

    await page.getByRole("button", { name: /⏹️ Stop Recording/i }).click();

    // Online-only without Google API key reports missing key and skips auto-capture
    await page.locator('button[title="Open Settings"]').click();
    await page.getByPlaceholder("Enter Google AI API Key").fill("");
    await page.getByRole("button", { name: "Save", exact: true }).click();

    await page.getByRole("button", { name: "+ New Session" }).click();
    await page.getByRole("button", { name: /🎙️ Start Recording/i }).click();
    await expect(
      page.getByText(/Google AI API key is missing.*auto-capture skipped\./i),
    ).toBeVisible({ timeout: 5000 });
    await page.waitForTimeout(1000);
    await expect(
      page.getByRole("button", { name: /Video Moments \(/i }),
    ).toHaveCount(0);
    expect(
      await page.evaluate(() => (window as any).__decisionRequests.length),
    ).toBe(countAfterError);

    await page.getByRole("button", { name: /⏹️ Stop Recording/i }).click();
  });
});

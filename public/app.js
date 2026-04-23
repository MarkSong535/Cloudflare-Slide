import {
  GlobalWorkerOptions,
  getDocument,
} from "./vendor/pdf.mjs";

GlobalWorkerOptions.workerSrc = new URL("./vendor/pdf.worker.mjs", import.meta.url).toString();

const role = document.body.dataset.role ?? "viewer";
const pageUrl = new URL(window.location.href);
const protocol = window.location.protocol === "https:" ? "wss" : "ws";
const socketPath = role === "admin" ? "/admin/ws" : "/viewer/ws";
const viewerCode = getViewerAccessCode(pageUrl);

const state = {
  accessCode: "",
  connectionStatus: "Connecting",
  currentSlide: 0,
  pageCount: 0,
  pdfDoc: null,
  pdfKey: null,
  renderSequence: 0,
  socket: null,
  timerElapsedMs: 0,
  timerRunning: false,
  timerStartedAtMs: 0,
  timerTickHandle: null,
  uploadInFlight: false,
  viewerExposureHandle: null,
};

const elements = {
  canvas: document.getElementById("slide-canvas"),
  accessCodeInput: document.getElementById("access-code-input"),
  clockLabel: document.getElementById("clock-label"),
  connectionStatus: document.getElementById("connection-status"),
  controllerLink: document.getElementById("controller-link"),
  controllerQrCloseButton: document.getElementById("controller-qr-close-button"),
  controllerQrImage: document.getElementById("controller-qr-image"),
  controllerQrLink: document.getElementById("controller-qr-link"),
  controllerQrModal: document.getElementById("controller-qr-modal"),
  endSessionButton: document.getElementById("end-session-button"),
  emptyState: document.getElementById("empty-state"),
  fileInput: document.getElementById("file-input"),
  fullscreenButton: document.getElementById("fullscreen-button"),
  generateCodeButton: document.getElementById("generate-code-button"),
  saveCodeButton: document.getElementById("save-code-button"),
  slideLabel: document.getElementById("slide-label"),
  stage: document.getElementById("stage"),
  timerLabel: document.getElementById("timer-label"),
  timerResetButton: document.getElementById("timer-reset-button"),
  timerToggleButton: document.getElementById("timer-toggle-button"),
  viewerLink: document.getElementById("viewer-link"),
  viewerNotice: document.getElementById("viewer-notice"),
  viewerNoticeCopy: document.getElementById("viewer-notice-copy"),
  viewerNoticeTitle: document.getElementById("viewer-notice-title"),
};

bindUi();
void initialize();

window.addEventListener("resize", () => {
  if (state.pdfDoc) {
    void renderCurrentSlide();
  }
});

document.addEventListener("fullscreenchange", () => {
  updateFullscreenUi();
});

async function initialize() {
  startClock();
  updateTimerUi();
  updateFullscreenUi();

  const initialState = await fetchInitialState();
  if (initialState.ok && initialState.data) {
    await applyState(initialState.data);
  }

  if (role === "viewer" && !viewerCode) {
    updateConnectionStatus("Invalid link");
    clearViewerPresentation();
    showViewerNotice(
      "Invalid link",
      "This viewer link is missing an access code. Ask the presenter for a fresh link.",
    );
    return;
  }

  if (role === "viewer" && !initialState.ok) {
    if (initialState.status === 403) {
      updateConnectionStatus("Invalid link");
      clearViewerPresentation();
      showViewerNotice(
        "Invalid link",
        "This viewer link is invalid or has expired. Ask the presenter for the current link.",
      );
      return;
    }

    updateConnectionStatus("Connection issue");
    clearViewerPresentation();
    showViewerNotice(
      "Connection issue",
      "We could not reach the presentation right now. Please try refreshing in a moment.",
    );
    return;
  }

  connect();
}

function bindUi() {
  elements.fullscreenButton?.addEventListener("click", async () => {
    const target = document.documentElement;

    if (!document.fullscreenElement) {
      await target.requestFullscreen();
      return;
    }

    await document.exitFullscreen();
  });

  if (role !== "admin") {
    return;
  }

  elements.fileInput?.addEventListener("change", (event) => {
    void uploadPdf(event);
  });

  elements.endSessionButton?.addEventListener("click", () => {
    clearSession();
  });

  elements.saveCodeButton?.addEventListener("click", () => {
    setAccessCode();
  });

  elements.generateCodeButton?.addEventListener("click", () => {
    sendMessage({ type: "GENERATE_ACCESS_CODE" });
  });

  elements.accessCodeInput?.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      setAccessCode();
    }
  });

  elements.timerToggleButton?.addEventListener("click", () => {
    toggleTimer();
  });

  elements.timerResetButton?.addEventListener("click", () => {
    resetTimer();
  });

  elements.controllerLink?.addEventListener("click", (event) => {
    event.preventDefault();
    openControllerQrModal();
  });

  elements.controllerQrCloseButton?.addEventListener("click", () => {
    closeControllerQrModal();
  });

  elements.controllerQrModal?.addEventListener("click", (event) => {
    if (event.target === elements.controllerQrModal) {
      closeControllerQrModal();
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      closeControllerQrModal();
      return;
    }

    if (
      event.target instanceof HTMLElement &&
      ["INPUT", "TEXTAREA", "SELECT"].includes(event.target.tagName)
    ) {
      return;
    }

    if (event.code === "ArrowRight" || event.code === "Space") {
      event.preventDefault();
      requestSlide(state.currentSlide + 1);
      return;
    }

    if (event.code === "ArrowLeft") {
      event.preventDefault();
      requestSlide(state.currentSlide - 1);
    }
  });
}

async function fetchInitialState() {
  const statePath = role === "admin" ? "/admin/state" : "/viewer/state";
  const requestUrl = new URL(statePath, window.location.origin);

  if (role === "viewer" && viewerCode) {
    applyViewerAccessCode(requestUrl, viewerCode);
  }

  try {
    const response = await fetch(requestUrl);
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
      };
    }

    return {
      data: await response.json(),
      ok: true,
      status: response.status,
    };
  } catch {
    return {
      ok: false,
      status: 0,
    };
  }
}

function connect() {
  updateConnectionStatus("Connecting");

  const socketUrl = new URL(`${protocol}://${window.location.host}${socketPath}`);

  if (role === "viewer" && viewerCode) {
    applyViewerAccessCode(socketUrl, viewerCode);
  }

  const socket = new WebSocket(socketUrl);

  state.socket = socket;

  socket.addEventListener("open", () => {
    updateConnectionStatus("Live");
    cancelViewerExposureLock();
  });

  socket.addEventListener("message", (event) => {
    void applyStateMessage(event.data);
  });

  socket.addEventListener("close", () => {
    if (role === "viewer" && socket.code === 4001) {
      updateConnectionStatus("Invalid link");
      clearViewerPresentation();
      showViewerNotice(
        "Invalid link",
        "This viewer link has been replaced. Ask the presenter for the newest link.",
      );
      return;
    }

    updateConnectionStatus("Reconnecting");

    if (role === "viewer") {
      scheduleViewerExposureLock(
        "Reconnecting",
        "Trying to reconnect to the presentation. Access will clear if the session does not resume shortly.",
      );
    }

    window.setTimeout(connect, 1000);
  });

  socket.addEventListener("error", () => {
    updateConnectionStatus("Connection issue");

    if (role === "viewer") {
      scheduleViewerExposureLock(
        "Connection issue",
        "We lost contact with the presentation. Access will clear if the session does not resume shortly.",
      );
    }
  });
}

async function applyStateMessage(rawMessage) {
  let payload;

  try {
    payload = JSON.parse(rawMessage);
  } catch {
    return;
  }

  if (!payload || typeof payload !== "object") {
    return;
  }

  await applyState(payload);
}

async function applyState(payload) {
  const nextAccessCode =
    typeof payload.accessCode === "string" ? payload.accessCode : state.accessCode;
  const accessCodeChanged = nextAccessCode !== state.accessCode;
  state.accessCode = nextAccessCode;
  syncAccessCodeUi();
  applyTimerState(payload);

  const nextPdfKey = typeof payload.pdfKey === "string" ? payload.pdfKey : null;
  const nextPageCount =
    Number.isFinite(payload.pageCount) && payload.pageCount > 0
      ? payload.pageCount
      : 0;
  const nextSlide =
    Number.isFinite(payload.slide) && payload.slide >= 0 ? payload.slide : 0;

  if (
    nextPdfKey &&
    (nextPdfKey !== state.pdfKey || (role === "viewer" && accessCodeChanged))
  ) {
    await loadPdf(nextPdfKey, nextPageCount);
  } else if (!nextPdfKey) {
    await resetDeck();
  } else if (nextPageCount && nextPageCount !== state.pageCount) {
    state.pageCount = nextPageCount;
  }

  state.currentSlide = clampSlide(nextSlide);
  updateSlideLabel();

  if (state.pdfDoc) {
    await renderCurrentSlide();
  }
}

async function loadPdf(pdfKey, announcedPageCount) {
  const sequence = ++state.renderSequence;

  if (state.pdfDoc) {
    await state.pdfDoc.destroy();
  }

  const loadingTask = getDocument(getPdfUrl(pdfKey));
  const pdfDoc = await loadingTask.promise;

  if (sequence !== state.renderSequence) {
    await pdfDoc.destroy();
    return;
  }

  state.pdfDoc = pdfDoc;
  state.pdfKey = pdfKey;
  state.pageCount = announcedPageCount || pdfDoc.numPages;
  state.currentSlide = clampSlide(state.currentSlide);
  cancelViewerExposureLock();
  hideViewerNotice();

  if (elements.emptyState) {
    elements.emptyState.hidden = true;
  }
  if (elements.stage) {
    elements.stage.hidden = false;
  }
  updateSlideLabel();

  if (role === "admin" && state.pageCount !== pdfDoc.numPages) {
    sendMessage({
      type: "SET_PAGE_COUNT",
      pageCount: pdfDoc.numPages,
    });
    state.pageCount = pdfDoc.numPages;
  }
}

async function resetDeck() {
  if (state.pdfDoc) {
    await state.pdfDoc.destroy();
  }

  state.currentSlide = 0;
  state.pageCount = 0;
  state.pdfDoc = null;
  state.pdfKey = null;
  clearCanvas();

  if (role === "admin") {
    if (elements.stage) {
      elements.stage.hidden = true;
    }
    if (elements.emptyState) {
      elements.emptyState.hidden = false;
    }
  } else {
    if (elements.stage) {
      elements.stage.hidden = true;
    }

    showViewerNotice(
      "Waiting for the presenter",
      "The presentation will appear here as soon as the presenter starts sharing.",
    );
  }

  updateSlideLabel();
}

async function renderCurrentSlide() {
  if (!state.pdfDoc) {
    return;
  }

  const sequence = ++state.renderSequence;
  const page = await state.pdfDoc.getPage(state.currentSlide + 1);

  if (sequence !== state.renderSequence) {
    return;
  }

  const stageBounds = elements.stage.getBoundingClientRect();
  const baseViewport = page.getViewport({ scale: 1 });
  const fitScale = Math.max(
    Math.min(
      Math.max(stageBounds.width, 320) / baseViewport.width,
      Math.max(stageBounds.height, 240) / baseViewport.height,
    ),
    0.1,
  );
  const viewport = page.getViewport({ scale: fitScale });
  const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
  const canvas = elements.canvas;
  const context = canvas.getContext("2d");

  if (!context) {
    return;
  }

  canvas.width = Math.floor(viewport.width * pixelRatio);
  canvas.height = Math.floor(viewport.height * pixelRatio);
  canvas.style.width = `${viewport.width}px`;
  canvas.style.height = `${viewport.height}px`;

  context.setTransform(1, 0, 0, 1, 0, 0);
  context.clearRect(0, 0, canvas.width, canvas.height);

  const renderTask = page.render({
    canvasContext: context,
    transform:
      pixelRatio === 1 ? null : [pixelRatio, 0, 0, pixelRatio, 0, 0],
    viewport,
  });

  await renderTask.promise;
}

function requestSlide(nextSlide) {
  if (role !== "admin" || !state.pdfKey) {
    return;
  }

  sendMessage({
    type: "SET_SLIDE",
    slide: clampSlide(nextSlide),
  });
}

function clearSession() {
  if (role !== "admin") {
    return;
  }

  sendMessage({ type: "CLEAR_SESSION" });
}

function setAccessCode() {
  if (role !== "admin" || !elements.accessCodeInput) {
    return;
  }

  const code = sanitizeCode(elements.accessCodeInput.value);
  if (!code) {
    return;
  }

  sendMessage({
    type: "SET_ACCESS_CODE",
    code,
  });
}

async function uploadPdf(event) {
  if (state.uploadInFlight) {
    return;
  }

  const file = event.target.files?.[0];
  if (!file) {
    return;
  }

  if ((file.type || "application/pdf") !== "application/pdf") {
    updateConnectionStatus("Select a PDF file");
    return;
  }

  state.uploadInFlight = true;
  updateConnectionStatus("Uploading");

  try {
    const pdfBuffer = await file.arrayBuffer();
    const probeTask = getDocument({ data: pdfBuffer });
    const probeDoc = await probeTask.promise;
    const pageCount = probeDoc.numPages;
    await probeDoc.destroy();

    const formData = new FormData();
    formData.append("file", file);

    const response = await fetch("/admin/upload", {
      body: formData,
      method: "POST",
    });

    if (!response.ok) {
      throw new Error("Upload failed");
    }

    const payload = await response.json();

    sendMessage({
      fileName: payload.fileName || file.name,
      type: "SET_PDF",
      pageCount,
      pdfKey: payload.key,
      uploadedAt: payload.uploadedAt || Date.now(),
    });
    updateConnectionStatus("Live");
  } catch {
    updateConnectionStatus("Upload failed");
  } finally {
    state.uploadInFlight = false;
    event.target.value = "";
  }
}

function sendMessage(payload) {
  if (state.socket?.readyState !== WebSocket.OPEN) {
    return;
  }

  state.socket.send(JSON.stringify(payload));
}

function updateConnectionStatus(label) {
  state.connectionStatus = label;
  if (elements.connectionStatus) {
    elements.connectionStatus.textContent = label;
  }
}

function updateSlideLabel() {
  if (!elements.slideLabel) {
    return;
  }

  if (!state.pdfDoc || !state.pageCount) {
    elements.slideLabel.textContent = "No deck loaded";
    return;
  }

  elements.slideLabel.textContent = `Slide ${state.currentSlide + 1} of ${state.pageCount}`;
}

function clearCanvas() {
  const context = elements.canvas?.getContext("2d");
  if (!context || !elements.canvas) {
    return;
  }

  context.setTransform(1, 0, 0, 1, 0, 0);
  context.clearRect(0, 0, elements.canvas.width, elements.canvas.height);
}

function updateFullscreenUi() {
  document.body.classList.toggle("is-fullscreen", Boolean(document.fullscreenElement));
}

function showViewerNotice(title, copy) {
  if (role !== "viewer" || !elements.viewerNotice) {
    return;
  }

  elements.viewerNotice.hidden = false;

  if (elements.viewerNoticeTitle) {
    elements.viewerNoticeTitle.textContent = title;
  }

  if (elements.viewerNoticeCopy) {
    elements.viewerNoticeCopy.textContent = copy;
  }
}

function hideViewerNotice() {
  if (role !== "viewer" || !elements.viewerNotice) {
    return;
  }

  elements.viewerNotice.hidden = true;
}

function syncAccessCodeUi() {
  if (role !== "admin") {
    return;
  }

  if (elements.accessCodeInput && state.accessCode) {
    elements.accessCodeInput.value = state.accessCode;
  }

  if (elements.viewerLink) {
    const origin = window.location.origin.replace(/\/$/, "");
    const encodedCode = state.accessCode ? encodeURIComponent(state.accessCode) : "";
    const link = encodedCode ? `${origin}?${encodedCode}` : origin;

    elements.viewerLink.href = link;
    elements.viewerLink.textContent = link;
  }

  if (elements.controllerLink) {
    const origin = window.location.origin.replace(/\/$/, "");
    const encodedCode = state.accessCode ? encodeURIComponent(state.accessCode) : "";
    const link = encodedCode ? `${origin}/control?${encodedCode}` : `${origin}/control`;

    elements.controllerLink.href = link;
    elements.controllerLink.textContent = link;
  }

  if (elements.controllerQrLink && elements.controllerQrImage) {
    const qrUrl = new URL("/admin/control-qr.svg", window.location.origin);

    if (state.accessCode) {
      qrUrl.searchParams.set("code", state.accessCode);
      elements.controllerQrImage.src = qrUrl.toString();
      elements.controllerQrImage.hidden = false;
      elements.controllerLink?.removeAttribute("aria-disabled");
    } else {
      elements.controllerQrImage.removeAttribute("src");
      elements.controllerQrImage.hidden = true;
      elements.controllerLink?.setAttribute("aria-disabled", "true");
      closeControllerQrModal();
    }

    elements.controllerQrLink.href = elements.controllerLink?.href || "/control";
  }
}

function openControllerQrModal() {
  if (role !== "admin" || !elements.controllerQrModal || !state.accessCode) {
    return;
  }

  elements.controllerQrModal.hidden = false;
  document.body.classList.add("modal-open");
}

function closeControllerQrModal() {
  if (!elements.controllerQrModal || elements.controllerQrModal.hidden) {
    return;
  }

  elements.controllerQrModal.hidden = true;
  document.body.classList.remove("modal-open");
}

function getPdfUrl(pdfKey) {
  const pdfUrl = new URL(
    role === "admin" ? `/admin/pdf/${pdfKey}` : `/viewer/pdf/${pdfKey}`,
    window.location.origin,
  );

  if (role === "viewer" && viewerCode) {
    applyViewerAccessCode(pdfUrl, viewerCode);
  }

  return pdfUrl.toString();
}

function getViewerAccessCode(url) {
  const rawQuery = url.search.startsWith("?") ? url.search.slice(1) : url.search;
  if (rawQuery && !rawQuery.includes("=")) {
    return sanitizeCode(decodeURIComponent(rawQuery));
  }

  return sanitizeCode(url.searchParams.get("code") ?? "");
}

function applyViewerAccessCode(url, code) {
  url.search = code ? `?${encodeURIComponent(code)}` : "";
}

function startClock() {
  if (!elements.clockLabel) {
    return;
  }

  const formatter = new Intl.DateTimeFormat([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

  const renderClock = () => {
    elements.clockLabel.textContent = formatter.format(new Date());
  };

  renderClock();
  window.setInterval(renderClock, 1000);
}

function toggleTimer() {
  if (role !== "admin") {
    return;
  }

  sendMessage({ type: "TOGGLE_TIMER" });
}

function resetTimer() {
  if (role !== "admin") {
    return;
  }

  sendMessage({ type: "RESET_TIMER" });
}

function updateTimerUi() {
  if (elements.timerLabel) {
    const elapsedMs = getTimerElapsedMs();
    elements.timerLabel.textContent = formatDuration(elapsedMs);
  }

  if (elements.timerToggleButton) {
    elements.timerToggleButton.textContent = state.timerRunning ? "Pause" : "Start";
  }
}

function getTimerElapsedMs() {
  if (!state.timerRunning) {
    return state.timerElapsedMs;
  }

  return state.timerElapsedMs + (Date.now() - state.timerStartedAtMs);
}

function applyTimerState(payload) {
  const hasTimerState =
    Number.isFinite(payload.timerElapsedMs) ||
    typeof payload.timerRunning === "boolean" ||
    Number.isFinite(payload.timerStartedAtMs);

  if (!hasTimerState) {
    return;
  }

  state.timerElapsedMs =
    Number.isFinite(payload.timerElapsedMs) && payload.timerElapsedMs >= 0
      ? payload.timerElapsedMs
      : 0;
  state.timerRunning = Boolean(payload.timerRunning);
  state.timerStartedAtMs =
    state.timerRunning &&
    Number.isFinite(payload.timerStartedAtMs) &&
    payload.timerStartedAtMs > 0
      ? payload.timerStartedAtMs
      : 0;

  syncTimerTicker();
  updateTimerUi();
}

function syncTimerTicker() {
  if (state.timerTickHandle) {
    window.clearInterval(state.timerTickHandle);
    state.timerTickHandle = null;
  }

  if (!state.timerRunning) {
    return;
  }

  state.timerTickHandle = window.setInterval(() => {
    updateTimerUi();
  }, 1000);
}

function formatDuration(durationMs) {
  const totalSeconds = Math.max(0, Math.floor(durationMs / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  return [hours, minutes, seconds]
    .map((value) => String(value).padStart(2, "0"))
    .join(":");
}

function sanitizeCode(value) {
  if (typeof value !== "string") {
    return "";
  }

  return value
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 64);
}

function clampSlide(index) {
  const numericIndex = Number.parseInt(index, 10);
  if (!Number.isFinite(numericIndex) || numericIndex < 0) {
    return 0;
  }

  if (state.pageCount > 0) {
    return Math.min(numericIndex, state.pageCount - 1);
  }

  return numericIndex;
}

function clearViewerPresentation() {
  if (role !== "viewer") {
    return;
  }

  if (state.pdfDoc) {
    void state.pdfDoc.destroy();
  }

  state.pdfDoc = null;
  state.pdfKey = null;
  state.pageCount = 0;
  state.currentSlide = 0;

  clearCanvas();

  if (elements.stage) {
    elements.stage.hidden = true;
  }
}

function scheduleViewerExposureLock(title, copy) {
  if (role !== "viewer") {
    return;
  }

  showViewerNotice(title, copy);

  if (state.viewerExposureHandle) {
    window.clearTimeout(state.viewerExposureHandle);
  }

  state.viewerExposureHandle = window.setTimeout(() => {
    clearViewerPresentation();
    showViewerNotice(
      "Session paused",
      "Viewer access was cleared because the presentation could not be confirmed.",
    );
    state.viewerExposureHandle = null;
  }, 10000);
}

function cancelViewerExposureLock() {
  if (!state.viewerExposureHandle) {
    return;
  }

  window.clearTimeout(state.viewerExposureHandle);
  state.viewerExposureHandle = null;
}

const pageUrl = new URL(window.location.href);
const protocol = window.location.protocol === "https:" ? "wss" : "ws";
const accessCode = getAccessCode(pageUrl);

const state = {
  connectionStatus: "Connecting",
  currentSlide: 0,
  invalidLink: false,
  pageCount: 0,
  pdfKey: null,
  pdfName: "",
  socket: null,
  timerElapsedMs: 0,
  timerRunning: false,
  timerStartedAtMs: 0,
  timerTickHandle: null,
};

const elements = {
  clockLabel: document.getElementById("clock-label"),
  connectionStatus: document.getElementById("connection-status"),
  deckLabel: document.getElementById("deck-label"),
  message: document.getElementById("controller-message"),
  messageCopy: document.getElementById("controller-message-copy"),
  messageTitle: document.getElementById("controller-message-title"),
  nextButton: document.getElementById("next-slide-button"),
  prevButton: document.getElementById("prev-slide-button"),
  slideLabel: document.getElementById("slide-label"),
  timerLabel: document.getElementById("timer-label"),
  timerResetButton: document.getElementById("timer-reset-button"),
  timerToggleButton: document.getElementById("timer-toggle-button"),
};

bindUi();
void initialize();

function bindUi() {
  elements.prevButton?.addEventListener("click", () => {
    requestSlide(state.currentSlide - 1);
  });

  elements.nextButton?.addEventListener("click", () => {
    requestSlide(state.currentSlide + 1);
  });

  elements.timerToggleButton?.addEventListener("click", () => {
    toggleTimer();
  });

  elements.timerResetButton?.addEventListener("click", () => {
    resetTimer();
  });
}

async function initialize() {
  startClock();
  updateTimerUi();
  updateNavigation();
  updateDeckSummary();

  if (!accessCode) {
    invalidateLink(
      "This controller link is missing an access code. Open the latest control link from the presenter console.",
    );
    return;
  }

  const initialState = await fetchInitialState();
  if (initialState.ok && initialState.data) {
    applyState(initialState.data);
  }

  if (!initialState.ok) {
    if (initialState.status === 403) {
      invalidateLink(
        "This controller link is invalid or has expired. Open the latest control link from the presenter console.",
      );
      return;
    }

    updateConnectionStatus("Connection issue");
    showMessage(
      "Connection issue",
      "We could not reach the session right now. Trying again in the background.",
    );
  }

  connect();
}

async function fetchInitialState() {
  const requestUrl = new URL("/control/state", window.location.origin);
  applyAccessCode(requestUrl, accessCode);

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
  if (state.invalidLink || !accessCode) {
    return;
  }

  updateConnectionStatus(state.connectionStatus === "Live" ? "Reconnecting" : "Connecting");

  const socketUrl = new URL(`${protocol}://${window.location.host}/control/ws`);
  applyAccessCode(socketUrl, accessCode);

  const socket = new WebSocket(socketUrl);
  state.socket = socket;

  socket.addEventListener("open", () => {
    updateConnectionStatus("Live");
    updateMessage();
  });

  socket.addEventListener("message", (event) => {
    applyStateMessage(event.data);
  });

  socket.addEventListener("close", () => {
    if (state.socket === socket) {
      state.socket = null;
    }

    if (socket.code === 4001) {
      invalidateLink(
        "This controller link has been replaced. Open the newest control link from the presenter console.",
      );
      return;
    }

    updateConnectionStatus("Reconnecting");
    showMessage(
      "Reconnecting",
      "Trying to reconnect to the controller session.",
    );

    window.setTimeout(connect, 1000);
  });

  socket.addEventListener("error", () => {
    updateConnectionStatus("Connection issue");
    showMessage(
      "Connection issue",
      "We lost contact with the session. Trying again in the background.",
    );
  });
}

function applyStateMessage(rawMessage) {
  let payload;

  try {
    payload = JSON.parse(rawMessage);
  } catch {
    return;
  }

  if (!payload || typeof payload !== "object") {
    return;
  }

  applyState(payload);
}

function applyState(payload) {
  state.invalidLink = false;
  state.pdfKey = typeof payload.pdfKey === "string" ? payload.pdfKey : null;
  state.pdfName = typeof payload.pdfName === "string" ? payload.pdfName : "";
  state.pageCount =
    Number.isFinite(payload.pageCount) && payload.pageCount > 0 ? payload.pageCount : 0;
  state.currentSlide =
    Number.isFinite(payload.slide) && payload.slide >= 0
      ? clampSlide(payload.slide)
      : 0;

  applyTimerState(payload);
  updateDeckSummary();
  updateNavigation();
  updateMessage();
}

function updateDeckSummary() {
  if (elements.deckLabel) {
    if (state.invalidLink) {
      elements.deckLabel.textContent = "Unavailable";
    } else {
      elements.deckLabel.textContent = state.pdfKey
        ? state.pdfName || "Current deck"
        : "Waiting for presenter";
    }
  }

  if (!elements.slideLabel) {
    return;
  }

  if (state.invalidLink) {
    elements.slideLabel.textContent = "Open a fresh control link from the presenter console.";
    return;
  }

  if (!state.pdfKey || !state.pageCount) {
    elements.slideLabel.textContent = "No deck loaded";
    return;
  }

  elements.slideLabel.textContent = `Slide ${state.currentSlide + 1} of ${state.pageCount}`;
}

function updateMessage() {
  if (state.invalidLink) {
    return;
  }

  if (!state.pdfKey) {
    showMessage(
      "Waiting for the presenter",
      "The controller will wake up as soon as the presenter starts sharing.",
    );
    return;
  }

  hideMessage();
}

function updateNavigation() {
  const hasDeck = Boolean(state.pdfKey && state.pageCount);

  if (elements.prevButton) {
    elements.prevButton.disabled = !hasDeck || state.currentSlide <= 0;
  }

  if (elements.nextButton) {
    elements.nextButton.disabled =
      !hasDeck || state.currentSlide >= Math.max(state.pageCount - 1, 0);
  }
}

function requestSlide(nextSlide) {
  if (!state.pdfKey || !state.pageCount) {
    return;
  }

  sendMessage({
    type: "SET_SLIDE",
    slide: clampSlide(nextSlide),
  });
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

function showMessage(title, copy) {
  if (!elements.message) {
    return;
  }

  elements.message.hidden = false;

  if (elements.messageTitle) {
    elements.messageTitle.textContent = title;
  }

  if (elements.messageCopy) {
    elements.messageCopy.textContent = copy;
  }
}

function hideMessage() {
  if (elements.message) {
    elements.message.hidden = true;
  }
}

function invalidateLink(copy) {
  state.invalidLink = true;
  state.pageCount = 0;
  state.pdfKey = null;
  state.pdfName = "";
  state.currentSlide = 0;
  state.timerElapsedMs = 0;
  state.timerRunning = false;
  state.timerStartedAtMs = 0;
  syncTimerTicker();
  updateTimerUi();
  updateDeckSummary();
  updateNavigation();
  updateConnectionStatus("Invalid link");
  showMessage("Invalid link", copy);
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

function updateTimerUi() {
  if (elements.timerLabel) {
    elements.timerLabel.textContent = formatDuration(getTimerElapsedMs());
  }

  if (elements.timerToggleButton) {
    elements.timerToggleButton.textContent = state.timerRunning ? "Pause Timer" : "Start Timer";
    elements.timerToggleButton.disabled = state.invalidLink;
  }

  if (elements.timerResetButton) {
    elements.timerResetButton.disabled = state.invalidLink;
  }
}

function getTimerElapsedMs() {
  if (!state.timerRunning) {
    return state.timerElapsedMs;
  }

  return state.timerElapsedMs + (Date.now() - state.timerStartedAtMs);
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

function toggleTimer() {
  sendMessage({ type: "TOGGLE_TIMER" });
}

function resetTimer() {
  sendMessage({ type: "RESET_TIMER" });
}

function getAccessCode(url) {
  const rawQuery = url.search.startsWith("?") ? url.search.slice(1) : url.search;
  if (rawQuery && !rawQuery.includes("=")) {
    return sanitizeCode(decodeURIComponent(rawQuery));
  }

  return sanitizeCode(url.searchParams.get("code") ?? "");
}

function applyAccessCode(url, code) {
  url.search = code ? `?${encodeURIComponent(code)}` : "";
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

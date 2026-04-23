import { DurableObject } from "cloudflare:workers";

const STORAGE_KEY = "room-state";
const MAX_HISTORY_ITEMS = 24;

function generateAccessCode() {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(10));

  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("");
}

function sanitizeAccessCode(value) {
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

function defaultState(accessCode = generateAccessCode()) {
  return {
    accessCode,
    history: [],
    pageCount: 0,
    pdfKey: null,
    pdfName: null,
    slide: 0,
    timerElapsedMs: 0,
    timerRunning: false,
    timerStartedAtMs: 0,
  };
}

function normalizePageCount(value) {
  const pageCount = Number.parseInt(value, 10);
  if (!Number.isFinite(pageCount) || pageCount < 1) {
    return 0;
  }

  return pageCount;
}

function normalizeElapsedMs(value) {
  const elapsedMs = Number.parseInt(value, 10);
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) {
    return 0;
  }

  return elapsedMs;
}

function normalizeStartedAt(value) {
  const startedAt = Number.parseInt(value, 10);
  if (!Number.isFinite(startedAt) || startedAt < 1) {
    return 0;
  }

  return startedAt;
}

function normalizeUploadedAt(value) {
  const uploadedAt = Number.parseInt(value, 10);
  if (!Number.isFinite(uploadedAt) || uploadedAt < 1) {
    return Date.now();
  }

  return uploadedAt;
}

function normalizeDeckName(value) {
  if (typeof value !== "string") {
    return "Untitled PDF";
  }

  const name = value.trim().replace(/\s+/g, " ");
  if (!name) {
    return "Untitled PDF";
  }

  return name.slice(0, 180);
}

function isPdfKey(value) {
  return typeof value === "string" && value.endsWith(".pdf");
}

function clampSlide(slide, pageCount) {
  const numericSlide = Number.parseInt(slide, 10);
  if (!Number.isFinite(numericSlide) || numericSlide < 0) {
    return 0;
  }

  if (pageCount > 0) {
    return Math.min(numericSlide, pageCount - 1);
  }

  return numericSlide;
}

function getRoleFromUrl(url) {
  if (url.pathname.startsWith("/admin/")) {
    return "admin";
  }

  if (url.pathname.startsWith("/control/")) {
    return "controller";
  }

  return "viewer";
}

function extractAccessCode(url) {
  const rawQuery = url.search.startsWith("?") ? url.search.slice(1) : url.search;
  if (rawQuery && !rawQuery.includes("=")) {
    return decodeURIComponent(rawQuery);
  }

  return url.searchParams.get("code") ?? "";
}

function normalizeHistoryEntry(value) {
  if (!value || typeof value !== "object") {
    return null;
  }

  if (!isPdfKey(value.pdfKey)) {
    return null;
  }

  const pageCount = normalizePageCount(value.pageCount);
  if (!pageCount) {
    return null;
  }

  return {
    fileName: normalizeDeckName(value.fileName ?? value.pdfName),
    pageCount,
    pdfKey: value.pdfKey,
    uploadedAt: normalizeUploadedAt(value.uploadedAt),
  };
}

function normalizeHistory(value) {
  if (!Array.isArray(value)) {
    return [];
  }

  const history = [];
  const seen = new Set();

  for (const item of value) {
    const entry = normalizeHistoryEntry(item);
    if (!entry || seen.has(entry.pdfKey)) {
      continue;
    }

    seen.add(entry.pdfKey);
    history.push(entry);

    if (history.length >= MAX_HISTORY_ITEMS) {
      break;
    }
  }

  return history;
}

function upsertHistoryEntry(history, entry) {
  return [
    entry,
    ...history.filter((item) => item.pdfKey !== entry.pdfKey),
  ].slice(0, MAX_HISTORY_ITEMS);
}

function normalizeStoredState(stored) {
  const nextState = {
    ...defaultState(),
    ...(stored && typeof stored === "object" ? stored : {}),
  };

  nextState.accessCode =
    sanitizeAccessCode(nextState.accessCode) || generateAccessCode();
  nextState.history = normalizeHistory(nextState.history);
  nextState.timerElapsedMs = normalizeElapsedMs(nextState.timerElapsedMs);
  nextState.timerRunning = Boolean(nextState.timerRunning);
  nextState.timerStartedAtMs = nextState.timerRunning
    ? normalizeStartedAt(nextState.timerStartedAtMs) || Date.now()
    : 0;

  if (isPdfKey(nextState.pdfKey)) {
    nextState.pdfName = normalizeDeckName(nextState.pdfName);
    nextState.pageCount = normalizePageCount(nextState.pageCount);
    nextState.slide = clampSlide(nextState.slide, nextState.pageCount);

    const currentHistoryEntry = normalizeHistoryEntry({
      fileName: nextState.pdfName,
      pageCount: nextState.pageCount,
      pdfKey: nextState.pdfKey,
      uploadedAt:
        nextState.history.find((entry) => entry.pdfKey === nextState.pdfKey)?.uploadedAt ??
        Date.now(),
    });

    if (currentHistoryEntry) {
      nextState.history = upsertHistoryEntry(nextState.history, currentHistoryEntry);
    }
  } else {
    nextState.pageCount = 0;
    nextState.pdfKey = null;
    nextState.pdfName = null;
    nextState.slide = 0;
  }

  return nextState;
}

export class SlideRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.roomState = defaultState();

    this.ctx.blockConcurrencyWhile(async () => {
      const stored = await this.ctx.storage.get(STORAGE_KEY);
      this.roomState = normalizeStoredState(stored);
    });
  }

  async fetch(request) {
    const url = new URL(request.url);
    const wantsWebSocket =
      request.headers.get("Upgrade")?.toLowerCase() === "websocket";

    if (wantsWebSocket) {
      return this.handleWebSocket(url);
    }

    if (request.method === "GET" && url.pathname.endsWith("/state")) {
      return this.handleStateRequest(url);
    }

    return new Response("Not found", { status: 404 });
  }

  handleWebSocket(url) {
    const role = getRoleFromUrl(url);

    if (role !== "admin" && !this.isAuthorizedCode(extractAccessCode(url))) {
      return new Response("Forbidden", { status: 403 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ role });
    server.send(this.serializeState(role));

    return new Response(null, {
      status: 101,
      webSocket: client,
    });
  }

  handleStateRequest(url) {
    const role = getRoleFromUrl(url);

    if (role !== "admin" && !this.isAuthorizedCode(extractAccessCode(url))) {
      return Response.json({ error: "Invalid code" }, { status: 403 });
    }

    return Response.json(this.serializeObject(role));
  }

  async webSocketMessage(ws, message) {
    const payload = this.parseMessage(message);
    if (!payload) {
      return;
    }

    const attachment = ws.deserializeAttachment() ?? { role: "viewer" };
    const role = attachment.role ?? "viewer";

    switch (payload.type) {
      case "SET_PDF":
        if (role === "admin") {
          await this.handleSetPdf(payload);
          return;
        }
        break;
      case "SET_PAGE_COUNT":
        if (role === "admin") {
          await this.handleSetPageCount(payload);
          return;
        }
        break;
      case "SET_SLIDE":
        if (role === "admin" || role === "controller") {
          await this.handleSetSlide(payload);
          return;
        }
        break;
      case "ACTIVATE_PDF":
        if (role === "admin") {
          await this.handleActivatePdf(payload);
          return;
        }
        break;
      case "SET_ACCESS_CODE":
        if (role === "admin") {
          await this.handleSetAccessCode(payload);
          return;
        }
        break;
      case "GENERATE_ACCESS_CODE":
        if (role === "admin") {
          await this.handleGenerateAccessCode();
          return;
        }
        break;
      case "CLEAR_SESSION":
        if (role === "admin") {
          await this.handleClearSession();
          return;
        }
        break;
      case "TOGGLE_TIMER":
        if (role === "admin" || role === "controller") {
          await this.handleToggleTimer();
          return;
        }
        break;
      case "RESET_TIMER":
        if (role === "admin" || role === "controller") {
          await this.handleResetTimer();
          return;
        }
        break;
      default:
        break;
    }

    ws.send(this.serializeState(role));
  }

  async handleSetPdf(payload) {
    const entry = normalizeHistoryEntry({
      fileName: payload.fileName ?? payload.pdfName,
      pageCount: payload.pageCount,
      pdfKey: payload.pdfKey,
      uploadedAt: payload.uploadedAt,
    });

    if (!entry) {
      return;
    }

    this.roomState.pdfKey = entry.pdfKey;
    this.roomState.pdfName = entry.fileName;
    this.roomState.pageCount = entry.pageCount;
    this.roomState.slide = 0;
    this.roomState.history = upsertHistoryEntry(this.roomState.history, entry);

    await this.persistState();
    this.broadcast();
  }

  async handleSetPageCount(payload) {
    const nextPageCount = normalizePageCount(payload.pageCount);
    if (!nextPageCount || !this.roomState.pdfKey) {
      return;
    }

    this.roomState.pageCount = nextPageCount;
    this.roomState.slide = clampSlide(
      this.roomState.slide,
      this.roomState.pageCount,
    );
    this.syncCurrentDeckHistory();

    await this.persistState();
    this.broadcast();
  }

  async handleSetSlide(payload) {
    if (!this.roomState.pdfKey) {
      return;
    }

    this.roomState.slide = clampSlide(payload.slide, this.roomState.pageCount);

    await this.persistState();
    this.broadcast();
  }

  async handleActivatePdf(payload) {
    if (!isPdfKey(payload.pdfKey)) {
      return;
    }

    const match = this.roomState.history.find((entry) => entry.pdfKey === payload.pdfKey);
    if (!match) {
      return;
    }

    this.roomState.pdfKey = match.pdfKey;
    this.roomState.pdfName = match.fileName;
    this.roomState.pageCount = match.pageCount;
    this.roomState.slide = 0;
    this.roomState.history = upsertHistoryEntry(this.roomState.history, match);

    await this.persistState();
    this.broadcast();
  }

  async handleClearSession() {
    this.roomState.pageCount = 0;
    this.roomState.pdfKey = null;
    this.roomState.pdfName = null;
    this.roomState.slide = 0;

    await this.persistState();
    this.broadcast();
  }

  async handleSetAccessCode(payload) {
    const nextCode = sanitizeAccessCode(payload.code);
    if (!nextCode) {
      return;
    }

    await this.updateAccessCode(nextCode);
  }

  async handleGenerateAccessCode() {
    await this.updateAccessCode(generateAccessCode());
  }

  async handleToggleTimer() {
    const now = Date.now();

    if (this.roomState.timerRunning) {
      this.roomState.timerElapsedMs += Math.max(
        0,
        now - this.roomState.timerStartedAtMs,
      );
      this.roomState.timerRunning = false;
      this.roomState.timerStartedAtMs = 0;
    } else {
      this.roomState.timerRunning = true;
      this.roomState.timerStartedAtMs = now;
    }

    await this.persistState();
    this.broadcast();
  }

  async handleResetTimer() {
    this.roomState.timerElapsedMs = 0;
    this.roomState.timerRunning = false;
    this.roomState.timerStartedAtMs = 0;

    await this.persistState();
    this.broadcast();
  }

  async updateAccessCode(nextCode) {
    if (nextCode === this.roomState.accessCode) {
      this.broadcast();
      return;
    }

    this.roomState.accessCode = nextCode;
    await this.persistState();
    this.disconnectGuests();
    this.broadcast();
  }

  syncCurrentDeckHistory() {
    if (!this.roomState.pdfKey) {
      return;
    }

    const currentEntry = normalizeHistoryEntry({
      fileName: this.roomState.pdfName,
      pageCount: this.roomState.pageCount,
      pdfKey: this.roomState.pdfKey,
      uploadedAt:
        this.roomState.history.find((entry) => entry.pdfKey === this.roomState.pdfKey)
          ?.uploadedAt ?? Date.now(),
    });

    if (!currentEntry) {
      return;
    }

    this.roomState.history = upsertHistoryEntry(this.roomState.history, currentEntry);
  }

  async persistState() {
    await this.ctx.storage.put(STORAGE_KEY, this.roomState);
  }

  disconnectGuests() {
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = socket.deserializeAttachment() ?? { role: "viewer" };

      if (attachment.role !== "admin") {
        socket.close(4001, "Access code updated");
      }
    }
  }

  broadcast() {
    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState === WebSocket.OPEN) {
        const attachment = socket.deserializeAttachment() ?? { role: "viewer" };
        socket.send(this.serializeState(attachment.role));
      }
    }
  }

  serializeState(role = "viewer") {
    return JSON.stringify(this.serializeObject(role));
  }

  serializeObject(role = "viewer") {
    const sharedState = {
      pageCount: this.roomState.pageCount,
      pdfKey: this.roomState.pdfKey,
      pdfName: this.roomState.pdfName,
      slide: this.roomState.slide,
      timerElapsedMs: this.roomState.timerElapsedMs,
      timerRunning: this.roomState.timerRunning,
      timerStartedAtMs: this.roomState.timerStartedAtMs,
    };

    if (role === "admin") {
      return {
        ...sharedState,
        accessCode: this.roomState.accessCode,
        history: this.roomState.history,
      };
    }

    if (role === "controller") {
      return sharedState;
    }

    return {
      pageCount: this.roomState.pageCount,
      pdfKey: this.roomState.pdfKey,
      slide: this.roomState.slide,
    };
  }

  isAuthorizedCode(code) {
    return sanitizeAccessCode(code) === this.roomState.accessCode;
  }

  parseMessage(message) {
    if (typeof message !== "string") {
      return null;
    }

    try {
      const parsed = JSON.parse(message);
      if (!parsed || typeof parsed !== "object") {
        return null;
      }

      return parsed;
    } catch {
      return null;
    }
  }
}

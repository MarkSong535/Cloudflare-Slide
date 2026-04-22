import { DurableObject } from "cloudflare:workers";

const STORAGE_KEY = "room-state";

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
    pageCount: 0,
    pdfKey: null,
    slide: 0,
  };
}

function normalizePageCount(value) {
  const pageCount = Number.parseInt(value, 10);
  if (!Number.isFinite(pageCount) || pageCount < 1) {
    return 0;
  }

  return pageCount;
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
  return url.pathname.startsWith("/admin/") ? "admin" : "viewer";
}

function extractAccessCode(url) {
  const rawQuery = url.search.startsWith("?") ? url.search.slice(1) : url.search;
  if (rawQuery && !rawQuery.includes("=")) {
    return decodeURIComponent(rawQuery);
  }

  return url.searchParams.get("code") ?? "";
}

export class SlideRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.roomState = defaultState();

    this.ctx.blockConcurrencyWhile(async () => {
      const stored = await this.ctx.storage.get(STORAGE_KEY);

      if (stored && typeof stored === "object") {
        this.roomState = {
          ...defaultState(),
          ...stored,
        };
        this.roomState.accessCode =
          sanitizeAccessCode(this.roomState.accessCode) || generateAccessCode();
      }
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

    if (role === "viewer" && !this.isAuthorizedViewer(extractAccessCode(url))) {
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

    if (role === "viewer" && !this.isAuthorizedViewer(extractAccessCode(url))) {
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
    const isAdmin = attachment.role === "admin";

    if (!isAdmin) {
      ws.send(this.serializeState());
      return;
    }

    switch (payload.type) {
      case "SET_PDF":
        await this.handleSetPdf(payload);
        return;
      case "SET_PAGE_COUNT":
        await this.handleSetPageCount(payload);
        return;
      case "SET_SLIDE":
        await this.handleSetSlide(payload);
        return;
      case "SET_ACCESS_CODE":
        await this.handleSetAccessCode(payload);
        return;
      case "GENERATE_ACCESS_CODE":
        await this.handleGenerateAccessCode();
        return;
      case "CLEAR_SESSION":
        await this.handleClearSession();
        return;
      default:
        ws.send(this.serializeState("admin"));
    }
  }

  async handleSetPdf(payload) {
    if (typeof payload.pdfKey !== "string" || !payload.pdfKey.endsWith(".pdf")) {
      return;
    }

    this.roomState = {
      accessCode: this.roomState.accessCode,
      pageCount: normalizePageCount(payload.pageCount),
      pdfKey: payload.pdfKey,
      slide: 0,
    };

    await this.persistState();
    this.broadcast();
  }

  async handleSetPageCount(payload) {
    const nextPageCount = normalizePageCount(payload.pageCount);
    if (!nextPageCount) {
      return;
    }

    this.roomState.pageCount = nextPageCount;
    this.roomState.slide = clampSlide(
      this.roomState.slide,
      this.roomState.pageCount,
    );

    await this.persistState();
    this.broadcast();
  }

  async handleSetSlide(payload) {
    const nextSlide = clampSlide(payload.slide, this.roomState.pageCount);
    this.roomState.slide = nextSlide;

    await this.persistState();
    this.broadcast();
  }

  async handleClearSession() {
    this.roomState = defaultState(this.roomState.accessCode);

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

  async updateAccessCode(nextCode) {
    if (nextCode === this.roomState.accessCode) {
      this.broadcast();
      return;
    }

    this.roomState.accessCode = nextCode;
    await this.persistState();
    this.disconnectViewers();
    this.broadcast();
  }

  async persistState() {
    await this.ctx.storage.put(STORAGE_KEY, this.roomState);
  }

  disconnectViewers() {
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = socket.deserializeAttachment() ?? { role: "viewer" };

      if (attachment.role === "viewer") {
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
    if (role === "admin") {
      return this.roomState;
    }

    return {
      pageCount: this.roomState.pageCount,
      pdfKey: this.roomState.pdfKey,
      slide: this.roomState.slide,
    };
  }

  isAuthorizedViewer(code) {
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

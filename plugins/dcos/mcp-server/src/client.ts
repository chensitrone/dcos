import {
  DcosError,
  type CourtBoardItem,
  type DcosApi,
  type DcosErrorCode,
  type SubmitCommentInput,
  type SubmitCommentResult,
} from "./types.js";

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

type DcosApiClientOptions = {
  baseUrl?: string;
  apiKey?: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
};

const DEFAULT_BASE_URL = "http://127.0.0.1:3000";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function createDcosApiClient(options: DcosApiClientOptions = {}): DcosApi {
  const baseUrl = validateBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL);
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const apiKey = options.apiKey?.trim() || undefined;

  async function request(path: "/api/court-board" | "/api/court-board/comment", init: RequestInit) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(`${baseUrl}${path}`, {
        ...init,
        headers: {
          accept: "application/json",
          ...(init.body ? { "content-type": "application/json" } : {}),
          ...init.headers,
        },
        redirect: "error",
        signal: controller.signal,
      });
      const payload = await readJson(response);
      if (!response.ok) {
        const upstreamMessage = getErrorMessage(payload) ?? `DCOS API returned HTTP ${response.status}`;
        throw new DcosError(
          errorCodeForStatus(response.status),
          upstreamMessage,
          response.status,
          { status: response.status },
        );
      }
      return payload;
    } catch (error) {
      if (error instanceof DcosError) throw error;
      const message = error instanceof Error && error.name === "AbortError"
        ? "DCOS API request timed out"
        : "DCOS API request failed";
      throw new DcosError("UPSTREAM_ERROR", message);
    } finally {
      clearTimeout(timeout);
    }
  }

  function writeHeaders() {
    if (!apiKey) {
      throw new DcosError(
        "PERMISSION_DENIED",
        "Confirmed DCOS writes require DCOS_API_KEY; no write request was sent.",
      );
    }
    return { "X-DCOS-API-Key": apiKey };
  }

  return {
    async listBoardItems() {
      const payload = await request("/api/court-board", {
        method: "GET",
        headers: apiKey ? { "X-DCOS-API-Key": apiKey } : undefined,
      });
      if (!isRecord(payload) || !Array.isArray(payload.items)) {
        throw new DcosError("UPSTREAM_ERROR", "DCOS API returned an invalid court-board response");
      }
      return payload.items as CourtBoardItem[];
    },

    async createBoardItem(item) {
      const payload = await request("/api/court-board", {
        method: "POST",
        headers: writeHeaders(),
        body: JSON.stringify(item),
      });
      if (!isRecord(payload) || !isRecord(payload.item)) {
        throw new DcosError("UPSTREAM_ERROR", "DCOS API returned an invalid create response");
      }
      return payload.item as CourtBoardItem;
    },

    async submitComment(input: SubmitCommentInput): Promise<SubmitCommentResult> {
      const payload = await request("/api/court-board/comment", {
        method: "POST",
        headers: writeHeaders(),
        body: JSON.stringify(input),
      });
      if (!isRecord(payload) || typeof payload.dryRun !== "boolean" || !isRecord(payload.comment)) {
        throw new DcosError("UPSTREAM_ERROR", "DCOS API returned an invalid comment response");
      }
      const wroteCourtBoard = payload.dryRun === false;
      return {
        dryRun: payload.dryRun,
        wroteCourtBoard,
        comment: payload.comment as SubmitCommentResult["comment"],
      };
    },
  };
}

function validateBaseUrl(raw: string) {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new DcosError("INVALID_CONFIGURATION", "DCOS_BASE_URL must be a valid loopback URL");
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    !LOOPBACK_HOSTS.has(parsed.hostname) ||
    parsed.username ||
    parsed.password ||
    normalizedPath ||
    parsed.search ||
    parsed.hash
  ) {
    throw new DcosError(
      "INVALID_CONFIGURATION",
      "DCOS_BASE_URL must be an origin-only loopback URL without credentials, query, fragment, or path",
    );
  }
  return parsed.origin;
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new DcosError("UPSTREAM_ERROR", "DCOS API returned non-JSON content", response.status);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function getErrorMessage(value: unknown) {
  return isRecord(value) && typeof value.error === "string" ? value.error : undefined;
}

function errorCodeForStatus(status: number): DcosErrorCode {
  if (status === 400 || status === 422) return "INVALID_ARGUMENT";
  if (status === 401 || status === 403) return "PERMISSION_DENIED";
  if (status === 404) return "NOT_FOUND";
  if (status === 409) return "CONFLICT";
  return "UPSTREAM_ERROR";
}

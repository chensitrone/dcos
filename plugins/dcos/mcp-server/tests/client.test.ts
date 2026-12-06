import { createServer, type Server } from "node:http";
import { describe, expect, it, vi } from "vitest";

import { createDcosApiClient } from "../src/client.js";
import { pendingDecision } from "./fixtures.js";

describe("DCOS API client safety", () => {
  it.each([
    "https://example.com",
    "http://192.168.1.20:3000",
    "http://user:password@127.0.0.1:3000",
    "http://127.0.0.1:3000/path",
    "http://127.0.0.1:3000?token=secret",
  ])("rejects non-local or credential-bearing base URL %s", (baseUrl) => {
    expect(() => createDcosApiClient({ baseUrl, fetchImpl: vi.fn() })).toThrowError(
      expect.objectContaining({ code: "INVALID_CONFIGURATION" }),
    );
  });

  it("reads only the fixed court-board endpoint", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ items: [pendingDecision] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const client = createDcosApiClient({ baseUrl: "http://127.0.0.1:3000", fetchImpl });

    await expect(client.listBoardItems()).resolves.toEqual([pendingDecision]);
    expect(fetchImpl).toHaveBeenCalledWith(
      "http://127.0.0.1:3000/api/court-board",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("authenticates reads with the configured API key only in the request header", async () => {
    const apiKey = "read-test-secret";
    const fetchImpl = vi.fn(async (_input: string, init?: RequestInit) => {
      const authorized = new Headers(init?.headers).get("x-dcos-api-key") === apiKey;
      return Response.json(
        authorized ? { items: [pendingDecision] } : { error: "未通过读取鉴权。" },
        { status: authorized ? 200 : 401 },
      );
    });
    const client = createDcosApiClient({ apiKey: ` ${apiKey} `, fetchImpl });

    const items = await client.listBoardItems();

    expect(items).toEqual([pendingDecision]);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("http://127.0.0.1:3000/api/court-board");
    expect(init?.method).toBe("GET");
    expect(init?.body).toBeUndefined();
    expect(new Headers(init?.headers).get("x-dcos-api-key")).toBe(apiKey);
    expect(url).not.toContain(apiKey);
    expect(JSON.stringify(items)).not.toContain(apiKey);
  });

  it.each([
    { apiKey: undefined, serverKey: "read-test-secret", status: 401, code: "PERMISSION_DENIED" },
    { apiKey: "incorrect-read-secret", serverKey: "read-test-secret", status: 401, code: "PERMISSION_DENIED" },
    { apiKey: "read-test-secret", serverKey: undefined, status: 503, code: "UPSTREAM_ERROR" },
  ])("preserves server read denial for missing or incorrect credentials and unconfigured auth ($status)", async ({
    apiKey, serverKey, status, code,
  }) => {
    const fetchImpl = vi.fn(async (_input: string, init?: RequestInit) => {
      const suppliedKey = new Headers(init?.headers).get("x-dcos-api-key");
      if (!serverKey) {
        return Response.json({ error: "读取鉴权未配置：需设置 DCOS_WRITE_TOKEN 或 DCOS_API_KEY。" }, { status: 503 });
      }
      if (suppliedKey !== serverKey) {
        return Response.json({ error: "未通过读取鉴权。" }, { status: 401 });
      }
      return Response.json({ items: [pendingDecision] });
    });
    const client = createDcosApiClient({ apiKey, fetchImpl });

    const error = await client.listBoardItems().catch((caught: unknown) => caught);

    expect(error).toMatchObject({ code, status, details: { status } });
    expect(fetchImpl).toHaveBeenCalledOnce();
    for (const credential of [apiKey, serverKey]) {
      if (credential) {
        expect(`${String(error)} ${JSON.stringify(error)}`).not.toContain(credential);
      }
    }
  });

  it.each(["read", "write"] as const)("rejects a real cross-origin 302 on %s without forwarding credentials", async (operation) => {
    const apiKey = "redirect-test-secret";
    let targetRequests = 0;
    let sourceRequests = 0;
    let sourceKey: string | string[] | undefined;
    let targetOrigin = "";
    const target = createServer((_request, response) => {
      targetRequests += 1;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ items: [pendingDecision], item: pendingDecision }));
    });
    const source = createServer((request, response) => {
      sourceRequests += 1;
      sourceKey = request.headers["x-dcos-api-key"];
      response.writeHead(302, { location: `${targetOrigin}/api/court-board` });
      response.end();
    });

    try {
      targetOrigin = await listenOnLoopback(target);
      const client = createDcosApiClient({ baseUrl: await listenOnLoopback(source), apiKey });
      const result = await (operation === "read"
        ? client.listBoardItems()
        : client.createBoardItem(pendingDecision)).catch((error: unknown) => error);

      expect(sourceRequests).toBe(1);
      expect(sourceKey).toBe(apiKey);
      expect(targetRequests).toBe(0);
      expect(result).toMatchObject({ code: "UPSTREAM_ERROR", message: "DCOS API request failed" });
      expect(`${String(result)} ${JSON.stringify(result)}`).not.toContain(apiKey);
    } finally {
      await Promise.all([closeTestServer(source), closeTestServer(target)]);
    }
  });

  it("requires a configured API key before a confirmed write", async () => {
    const fetchImpl = vi.fn();
    const client = createDcosApiClient({ baseUrl: "http://127.0.0.1:3000", fetchImpl });

    await expect(client.createBoardItem(pendingDecision)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("turns upstream failures into structured errors without leaking the API key", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ error: "state conflict" }), {
        status: 409,
        headers: { "content-type": "application/json" },
      }),
    );
    const client = createDcosApiClient({
      baseUrl: "http://localhost:3000/",
      apiKey: "super-secret-value",
      fetchImpl,
    });

    const error = await client.createBoardItem(pendingDecision).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "CONFLICT", status: 409, details: { status: 409 } });
    expect(JSON.stringify(error)).not.toContain("super-secret-value");
  });

  it("maps upstream authorization failures to permission denied", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
    );
    const client = createDcosApiClient({
      baseUrl: "http://127.0.0.1:3000",
      apiKey: "invalid-test-value",
      fetchImpl,
    });

    await expect(client.createBoardItem(pendingDecision)).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      status: 401,
    });
  });
});

async function listenOnLoopback(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server has no TCP address");
  return `http://127.0.0.1:${address.port}`;
}

async function closeTestServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchClientMetadataResource } from "../src/cimd-fetch";

afterEach(() => vi.unstubAllGlobals());

describe("client metadata fetch", () => {
  it("returns a normal document, asking the runtime not to follow redirects", async () => {
    vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
      new Request(url, init); // the real runtime must accept these options
      expect(init.redirect).toBe("manual");
      return new Response("{}");
    });
    expect((await fetchClientMetadataResource("https://client.example.com/meta.json")).status).toBe(200);
  });

  for (const status of [301, 302, 303, 307, 308]) {
    it(`refuses a ${status} redirect`, async () => {
      vi.stubGlobal("fetch", async () => new Response(null, { status, headers: { location: "https://elsewhere.example.com" } }));
      await expect(fetchClientMetadataResource("https://client.example.com/meta.json")).rejects.toThrow("redirect");
    });
  }

  it("lets 304 Not Modified through, so a cached document can be rechecked", async () => {
    vi.stubGlobal("fetch", async () => new Response(null, { status: 304 }));
    const response = await fetchClientMetadataResource("https://client.example.com/meta.json", { headers: { "if-none-match": '"v1"' } });
    expect(response.status).toBe(304);
  });

  it("refuses addresses that are not public HTTPS names", async () => {
    for (const url of ["http://client.example.com/m", "https://127.0.0.1/m", "https://localhost/m", "https://db.internal/m", "https://[::1]/m", "https://localhost./m", "https://db.internal./m", "https://2130706433/m"]) {
      await expect(fetchClientMetadataResource(url)).rejects.toThrow();
    }
  });
});

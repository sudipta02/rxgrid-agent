import { describe, it, expect } from "vitest";
import { routeOf, viaFunctionUrl } from "./route.js";

describe("routeOf", () => {
  it("reads a Function URL (payload 2.0) event", () => {
    expect(routeOf({ rawPath: "/chat", requestContext: { http: { method: "POST" } } })).toBe("POST /chat");
  });
  it("reads an API Gateway REST proxy event", () => {
    expect(routeOf({ resource: "/sessions", httpMethod: "POST" })).toBe("POST /sessions");
  });
  it("does not normalise paths, so variants fall through to 404", () => {
    expect(routeOf({ rawPath: "/chat/", requestContext: { http: { method: "POST" } } })).toBe("POST /chat/");
    expect(routeOf({ rawPath: "/Chat", requestContext: { http: { method: "post" } } })).toBe("POST /Chat");
    expect(routeOf({})).toBe(" ");
  });

  it("tells Function URL events (Lambda adds CORS) from REST ones (the handler adds CORS)", () => {
    expect(viaFunctionUrl({ rawPath: "/chat", requestContext: { http: { method: "POST" } } })).toBe(true);
    expect(viaFunctionUrl({ resource: "/chat", httpMethod: "POST" })).toBe(false);
  });
});

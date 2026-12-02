/** Event shapes the sanitizer Lambda accepts, and the route string it dispatches on. */
/** REST proxy (resource, httpMethod) or Function URL payload 2.0 (rawPath, requestContext.http). */
export interface ProxyEvent {
  resource?: string;
  httpMethod?: string;
  rawPath?: string;
  requestContext?: { http?: { method?: string } };
  headers?: Record<string, string | undefined> | null;
  body?: string | null;
  isBase64Encoded?: boolean;
}

/** "POST /chat" from either event shape. Unknown shapes give a route no case matches (404). */
export function routeOf(event: ProxyEvent): string {
  const method = event.requestContext?.http?.method ?? event.httpMethod ?? "";
  const path = event.rawPath ?? event.resource ?? "";
  return `${method.toUpperCase()} ${path}`;
}

/** True for a Function URL (payload 2.0) event, whose CORS headers Lambda adds itself. */
export function viaFunctionUrl(event: ProxyEvent): boolean {
  return typeof event.requestContext?.http?.method === "string";
}

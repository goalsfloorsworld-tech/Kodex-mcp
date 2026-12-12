import { metadataCorsOptionsRequestHandler, protectedResourceHandler } from "mcp-handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * RFC 9728 Protected Resource Metadata.
 *
 * Kodex uses a static bearer secret, not OAuth, so there is no authorization
 * server to advertise. This endpoint exists because withMcpAuth points its
 * 401/403 `WWW-Authenticate` challenges at it; clients that follow the pointer
 * get a well-formed document rather than a 404.
 */
const handler = protectedResourceHandler({ authServerUrls: [] });
const corsHandler = metadataCorsOptionsRequestHandler();

export { handler as GET, corsHandler as OPTIONS };

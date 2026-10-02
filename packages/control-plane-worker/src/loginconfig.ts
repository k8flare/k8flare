export function buildLoginConfig(env: Env): Response {
  const issuer = env.OIDC_ISSUER_URL;
  const clientID = env.OIDC_CLIENT_ID;

  if (!issuer || !clientID) {
    return new Response("OIDC not configured", { status: 404 });
  }

  return Response.json({ issuer, clientID });
}

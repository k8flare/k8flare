import assert from "node:assert/strict";
import { test } from "node:test";
import { buildLoginConfig } from "../src/loginconfig.ts";

test("returns issuer and clientID when configured", async () => {
  const env = { OIDC_ISSUER_URL: "https://example.com", OIDC_CLIENT_ID: "my-client" } as Env;
  const response = await buildLoginConfig(env);

  assert.equal(response.status, 200);
  const data = await response.json() as { issuer: string; clientID: string };
  assert.equal(data.issuer, "https://example.com");
  assert.equal(data.clientID, "my-client");
});

test("returns 404 when issuer is not configured", async () => {
  const env = { OIDC_CLIENT_ID: "my-client" } as Env;
  const response = buildLoginConfig(env);

  assert.equal(response.status, 404);
});

test("returns 404 when clientID is not configured", async () => {
  const env = { OIDC_ISSUER_URL: "https://example.com" } as Env;
  const response = buildLoginConfig(env);

  assert.equal(response.status, 404);
});

test("returns 404 when neither issuer nor clientID is configured", async () => {
  const env = {} as Env;
  const response = buildLoginConfig(env);

  assert.equal(response.status, 404);
});

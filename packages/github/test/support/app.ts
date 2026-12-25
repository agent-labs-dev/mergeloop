// The App, with a key generated for this test run: none is committed.
import { generateKeyPairSync } from "node:crypto";
import type { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { App } from "../../src/auth/Tokens.ts";

export const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
export const pkcs1 = keys.privateKey.export({ type: "pkcs1", format: "pem" }).toString();
export const pkcs8 = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();

/** App 42, signing with the run's key, over `http`. */
export const appLayer = (http: Layer.Layer<HttpClient.HttpClient>, pem = pkcs1) =>
  App.layer({ appId: 42, privateKey: Redacted.make(pem) }).pipe(Layer.provide(http));

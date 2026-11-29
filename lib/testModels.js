// lib/testModels.js
// The test site's model box (v2.2.4).
//
// On the test site, the profile menu has two boxes, one for the chat model and
// one for the photo-read model. Whatever is typed there rides along with each
// request, so trying a new model is a typed id instead of a Netlify env change
// and a redeploy. A blank box means the Netlify setting (AI_MODEL_CHAT,
// AI_MODEL_VISION), exactly as before.
//
// ONLY WHEN SIGNUPS ARE CLOSED. The gate is DISABLE_SIGNUP=true, the switch
// that makes a site invite-only, so every account on it is one the owner made
// by hand. With signups open, anyone could make an account and point the
// shared OpenRouter key at any model at any price. The live site keeps
// signups open, so if this file is ever carried over, it does nothing there.
//
// A typed model answers ALONE. There is no quiet fallback to another model,
// so the reply you read is the model you typed, and a bad id or a model that
// can't run here comes back as an error that says why (testModelError).

const MODEL_ID = /^[~@]?[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._:-]*$/i;
const MAX_LENGTH = 100;

/** True only on an invite-only deploy (the test site). */
export function testModelsEnabled() {
  return process.env.DISABLE_SIGNUP === "true";
}

/**
 * Read the optional `model` field of a request body.
 *
 * @param {unknown} value  body.model as sent
 * @returns {{ model: string|null, error: string|null }}
 *   model: the id to use, or null for the Netlify setting.
 *   error: set when the box holds something that isn't an OpenRouter id.
 *   Always { model: null, error: null } with signups open: the field is
 *   ignored there, never an error.
 */
export function readTestModel(value) {
  if (!testModelsEnabled()) return { model: null, error: null };
  if (value === undefined || value === null) return { model: null, error: null };
  if (typeof value !== "string") return { model: null, error: "test model has to be text" };
  const id = value.trim();
  if (!id) return { model: null, error: null };
  if (id.length > MAX_LENGTH || !MODEL_ID.test(id)) {
    return {
      model: null,
      error: `test model "${id.slice(0, MAX_LENGTH)}" isn't an OpenRouter id. It should look like vendor/model, e.g. openai/gpt-6-luna`,
    };
  }
  return { model: id, error: null };
}

/**
 * The error text for a typed model that didn't answer. Starts with
 * "test model", which is how the app knows to show it instead of the usual
 * in-character line.
 *
 * @param {string} model
 * @param {{ status?: number, message?: string }|null} failure  from openrouterChat's onFailure
 */
export function testModelError(model, failure) {
  const status = failure && failure.status ? ` (${failure.status})` : "";
  const why = failure && failure.message ? `: ${failure.message}` : ": no reply";
  return `test model ${model} failed${status}${why}`.slice(0, 400);
}

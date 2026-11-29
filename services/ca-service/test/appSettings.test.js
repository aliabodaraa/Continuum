// The settings ca-service takes from the gateway's signed claim (lib/appSettings.js forRequest), here the panel's
// language and colours, which the config route passes on to the SDK and the extension. node --test
const test = require("node:test");
const assert = require("node:assert/strict");

delete process.env.CONTINUUM_PANEL_LANGUAGE;
delete process.env.CONTINUUM_PANEL_THEME;
const { ENV, forRequest, versionFor } = require("../lib/appSettings");

test("the settings' version: the same settings give the same stamp, any change another", () => {
  const req = (cfg) => ({ identity: { settings: cfg } });
  const base = { panel: "show", ks: "on", ms: "on", lang: "auto", theme: "auto", m: [] };
  const v = versionFor(req(base));
  assert.match(v, /^[\w-]{12}$/);
  assert.equal(versionFor(req({ ...base })), v);
  for (const change of [{ ms: "off" }, { ks: "off" }, { panel: "hide" }, { lang: "ar" }, { theme: "dark" }, { kw: 2 }, { pa: "1" }, { m: ["mouse"] }]) {
    assert.notEqual(versionFor(req({ ...base, ...change })), v, JSON.stringify(change));
  }
});

test("without a claim: the deployment defaults, automatic language and colours", () => {
  assert.deepEqual([ENV.panelLanguage, ENV.panelTheme], ["auto", "auto"]);
  const st = forRequest({});
  assert.deepEqual([st.panelLanguage, st.panelTheme], ["auto", "auto"]);
});

test("the organisation's choice from the claim, and an unknown value falls back to the default", () => {
  const req = (cfg) => ({ identity: { settings: cfg } });
  let st = forRequest(req({ lang: "ar", theme: "dark", m: ["panelLanguage", "panelTheme"] }));
  assert.deepEqual([st.panelLanguage, st.panelTheme], ["ar", "dark"]);
  assert.deepEqual(st.managed, ["panelLanguage", "panelTheme"]);
  st = forRequest(req({ lang: "en", theme: "light" }));
  assert.deepEqual([st.panelLanguage, st.panelTheme], ["en", "light"]);
  st = forRequest(req({ lang: "fr", theme: "<script>" }));
  assert.deepEqual([st.panelLanguage, st.panelTheme], ["auto", "auto"]);
});

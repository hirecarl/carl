/**
 * Runs inside the page, in an isolated world: it shares the page's DOM but not its JavaScript, so
 * the page can't change or call these functions. A navigation throws the world away, and with it
 * every reference and plan. Values of password-like fields never leave the page.
 *
 * Kept as text because it is sent to the browser as is, whatever the bundler does to this file.
 */
export const pageScript = String.raw`(() => {
  if (globalThis.carl) return;
  const refs = new Map(), ids = new WeakMap(), plans = new Map(), secrets = new WeakSet();
  let next = 1;
  // A form's own properties can be hidden by fields with the same name, so read the originals.
  const getter = (type, name) => Object.getOwnPropertyDescriptor(type.prototype, name).get;
  const formAction = getter(HTMLFormElement, "action");
  const formMethod = getter(HTMLFormElement, "method");
  const formElements = getter(HTMLFormElement, "elements");
  const squash = (value, max) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
  const CONTROLS = "a[href],button,summary,input:not([type=hidden]),select,textarea,[contenteditable=''],[contenteditable=true],[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=radio],[role=switch],[role=option],[aria-expanded],[onclick]";
  const FIELDS = "input:not([type=submit],[type=button],[type=reset],[type=image]),select,textarea,[contenteditable=''],[contenteditable=true]";
  const SKIP = new Set(["script", "style", "noscript", "template", "svg", "head", "canvas"]);
  const BLOCK = /^(address|article|aside|blockquote|dd|div|dl|dt|fieldset|figcaption|footer|form|h[1-6]|header|hr|label|legend|li|main|nav|ol|p|pre|section|table|tr|ul)$/;
  const SECRET = /pass ?(word|code|phrase|wd)|\bpwd?\b|\bpin\b|one time|\botp\b|\b[2m]fa\b|\btotp\b|(verification|security|auth\w*|login|sms|access) code|\bcv[cv]2?\b|card ?(number|no\b|num)|\bcc ?(num|number|exp|csc)|\bssn\b|social security|\biban\b|account number|routing number|sort code|secret|recovery|seed phrase|private key/i;

  // A label can wrap its own field, whose options are not part of the name.
  const labelText = (l) => {
    const copy = l.cloneNode(true);
    for (const field of copy.querySelectorAll("input,select,textarea,button")) field.remove();
    return copy.textContent;
  };
  const label = (e) => {
    const by = (e.getAttribute("aria-labelledby") ?? "").split(/\s+/).map((id) => id && document.getElementById(id)?.innerText).filter(Boolean).join(" ");
    const own = e.matches("input[type=submit],input[type=button],input[type=reset]") ? e.value || e.type : "";
    const text = e.matches("input,select,textarea") ? "" : e.innerText;
    return squash(e.getAttribute("aria-label") || by || [...(e.labels ?? [])].map(labelText).join(" ") || own || text || e.getAttribute("placeholder") || e.getAttribute("title") || e.querySelector("img[alt]")?.getAttribute("alt") || e.getAttribute("name") || e.id, 160);
  };
  const isSecret = (e) => {
    if (secrets.has(e)) return true;
    const words = [e.getAttribute("name"), e.id, e.getAttribute("placeholder"), label(e)].join(" ").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_\W]+/g, " ");
    const secret = e.type === "password" || /password|one-time-code|(^|\s)cc-/i.test(e.getAttribute("autocomplete") ?? "") || SECRET.test(words);
    // Showing a password turns its field into plain text, so remember what it was.
    if (secret) secrets.add(e);
    return secret;
  };
  const kindOf = (e) => {
    if (e.matches(FIELDS)) return e.type === "file" ? "file" : "field";
    if (e.localName === "a" && /^https?:$/.test(e.protocol) && !(e.hash && e.href.split("#")[0] === location.href.split("#")[0])) return "link";
    const submits = (e.localName === "button" || e.localName === "input") && /^(submit|image)$/.test(e.type) && e.form;
    if (!submits && !e.closest("a[href]") && e.matches("summary,[aria-expanded],[role=tab]")) return "disclosure";
    return "control";
  };
  const valueOf = (e) => {
    if (e.type === "checkbox" || e.type === "radio") return String(e.checked);
    if (e.localName === "select") return [...e.selectedOptions].map((o) => squash(o.label, 200)).join(", ");
    return e.matches("input,textarea") ? e.value : e.innerText;
  };
  // For the approval card: the member must know when a field holds more than the card shows.
  const shown = (text) => {
    const more = squash(text).length - 300;
    return squash(text, 300) + (more > 0 ? "… (" + more + " more characters not shown)" : "");
  };
  const idOf = (e) => {
    let id = ids.get(e);
    if (!id) { id = next++; ids.set(e, id); refs.set(id, e); }
    return id;
  };
  const describeControl = (e) => {
    const kind = kindOf(e), quoted = (text) => JSON.stringify(squash(text, 300));
    const off = e.disabled || e.getAttribute("aria-disabled") === "true" ? " disabled" : "";
    if (kind === "file") return "[file upload " + quoted(label(e)) + ", not available]";
    if (kind !== "field") return "[" + idOf(e) + " " + (kind === "link" ? "link" : "button") + " " + quoted(label(e)) + off + "]";
    if (isSecret(e)) return "[" + idOf(e) + " private field " + quoted(label(e)) + ", only the member can fill it]";
    const options = e.localName === "select" ? " options " + [...e.options].slice(0, 30).map((o) => quoted(o.label)).join(", ") : "";
    return "[" + idOf(e) + " " + (e.localName === "input" ? e.type : e.localName) + " " + quoted(label(e)) + " = " + quoted(valueOf(e)) + options + off + "]";
  };
  const read = (offset, size) => {
    let out = "";
    const visit = (node) => {
      if (out.length > 300000) return;
      if (node.nodeType === Node.TEXT_NODE) { out += node.data.replace(/\s+/g, " "); return; }
      if (node.nodeType !== Node.ELEMENT_NODE || SKIP.has(node.localName)) return;
      const style = getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden") return;
      if (node.matches(CONTROLS)) {
        out += " " + describeControl(node) + " ";
        // A large clickable area can hold other controls.
        if (node.matches(FIELDS) || !node.querySelector(CONTROLS)) return;
      }
      if (node.localName === "iframe") { out += " [embedded frame, not readable] "; return; }
      if (node.localName === "img") { if (node.alt) out += " [image " + JSON.stringify(squash(node.alt, 200)) + "] "; return; }
      const block = BLOCK.test(node.localName);
      if (block) out += "\n";
      if (/^h[1-6]$/.test(node.localName)) out += "# ";
      for (const child of (node.shadowRoot ?? node).childNodes) visit(child);
      if (block) out += "\n"; else if (/^t[dh]$/.test(node.localName)) out += " | "; else if (node.localName === "br") out += "\n";
    };
    if (document.body) visit(document.body);
    const text = out.replace(/[^\S\n]+/g, " ").replace(/ ?\n[ \n]*/g, "\n").trim();
    return { url: location.href, title: squash(document.title, 200), text: text.slice(offset, offset + size), total: text.length };
  };

  const formOf = (e) => e.form ?? e.closest("form");
  const fieldsOf = (form) => form ? [...formElements.call(form)].filter((e) => e.matches("input:not([type=submit],[type=button],[type=reset],[type=image]),select,textarea")) : [];
  const areaOf = (e) => e.closest("form,dialog,[role=dialog],article,li,tr") ?? document.body;
  const target = (e, form) => {
    const submits = form && /^(submit|image)$/.test(e.type);
    return !submits ? undefined : { action: e.hasAttribute("formaction") ? e.formAction : formAction.call(form), method: (e.getAttribute("formmethod") ?? formMethod.call(form)).toUpperCase() };
  };
  // What a member approves. Kept in the page: it holds values Carl must not see.
  const shape = (e) => {
    const form = formOf(e);
    return JSON.stringify([location.href, e.isConnected, e.localName, e.type, label(e), !!e.disabled, e.getAttribute("href"), target(e, form), fieldsOf(form).map((f) => [f.name, f.type]), squash(areaOf(e).innerText, 20000)]);
  };
  const values = (plan) => {
    const all = new Map();
    for (const e of [plan.button, ...plan.fills.map((f) => f.e)].filter(Boolean)) {
      if (e.matches(FIELDS)) all.set(e, valueOf(e));
      for (const field of fieldsOf(formOf(e))) all.set(field, valueOf(field));
    }
    return all;
  };
  const same = (a, b) => a.size === b.size && [...a].every(([e, value]) => b.get(e) === value);
  const shapes = (plan) => JSON.stringify([plan.button, ...plan.fills.map((f) => f.e)].filter(Boolean).map(shape));

  const option = (e, value) => [...e.options].find((o) => o.label.trim() === value.trim()) ?? [...e.options].find((o) => o.value === value);
  const wanted = (e, value) => {
    if (e.type === "checkbox" || e.type === "radio") return String(/^(true|yes|on|1|checked)$/i.test(value.trim()));
    if (e.localName === "select") { const o = option(e, value); return o && squash(o.label, 200); }
    return value;
  };
  const plan = (id, buttonRef, fields) => {
    const find = (ref) => { const e = refs.get(ref); return e?.isConnected ? e : undefined; };
    const button = buttonRef === null ? undefined : find(buttonRef);
    if (buttonRef !== null && !button) return { error: "gone" };
    const fills = [];
    for (const { ref, value } of fields) {
      const e = find(ref);
      if (!e) return { error: "gone" };
      const kind = kindOf(e);
      if (kind === "file") return { error: "file" };
      if (kind !== "field") return { error: "not_field" };
      if (isSecret(e)) return { error: "secret" };
      if (e.disabled || e.readOnly) return { error: "disabled" };
      const value2 = wanted(e, value);
      if (value2 === undefined) return { error: "option" };
      fills.push({ e, value, wanted: value2 });
    }
    if (button && kindOf(button) === "file") return { error: "file" };
    if (button?.disabled) return { error: "disabled" };
    const made = { button, fills };
    made.shapes = shapes(made);
    made.values = values(made);
    plans.set(id, made);
    const form = formOf(button ?? fills[0]?.e ?? document.body);
    const filled = new Set(fills.map((f) => f.e));
    const others = fieldsOf(form).filter((e) => !filled.has(e) && !(/^(checkbox|radio)$/.test(e.type) && !e.checked));
    return {
      url: location.href,
      fills: fills.map((f) => ({ name: label(f.e), value: f.wanted })),
      others: others.filter((e) => e.type !== "hidden").map((e) => ({ name: label(e), value: isSecret(e) ? "(hidden)" : shown(valueOf(e)) })),
      hidden: others.filter((e) => e.type === "hidden").length,
      ...(button && {
        button: { kind: kindOf(button), name: label(button), href: button.localName === "a" ? button.href : "", nearby: squash(areaOf(button).innerText, 600) },
        sends: target(button, form),
      }),
    };
  };

  const set = (e, value) => {
    if (e.type === "checkbox" || e.type === "radio") { if (String(e.checked) !== value) e.click(); return; }
    e.focus();
    if (e.localName === "select") option(e, value).selected = true;
    else if (e.matches("input,textarea")) e.value = value;
    else e.textContent = value;
    e.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
    e.dispatchEvent(new Event("change", { bubbles: true }));
  };
  // One uninterrupted call: the page can't change between the check and the action.
  const act = (id) => {
    const made = plans.get(id);
    plans.delete(id);
    if (!made || shapes(made) !== made.shapes || !same(values(made), made.values)) return "changed";
    for (const { e, value, wanted: want } of made.fills) set(e, e.localName === "select" || !/^(true|false)$/.test(want) ? value : want);
    if (!made.button) return "done";
    if (made.fills.length) {
      // The page reacts to typing. Press only if the result is what the member saw.
      const expected = new Map(made.values);
      for (const { e, wanted: want } of made.fills) expected.set(e, want);
      if (shapes(made) !== made.shapes || !same(values(made), expected)) return "filled";
    }
    // Carl works in one tab.
    formOf(made.button)?.removeAttribute("target");
    made.button.click();
    return "done";
  };
  globalThis.carl = { read, plan, act };
})()`;

/** A small website that no network serves. The browser tests answer its requests themselves. */
export const site = "https://shop.example.com";

export interface SiteRequest {
  readonly method: string;
  readonly url: string;
  readonly body: string;
}

const html = (title: string, body: string) =>
  `<!doctype html><title>${title}</title><body>${body}</body>`;

const pages: Record<string, string> = {
  "/": html(
    "Shop",
    `<h1>Shop</h1><p>Two chairs in stock.</p>
    <a href="/chairs">Chairs</a> <a href="/account/delete">Delete account</a>
    <a href="/private-redirect">Mirror</a> <a href="http://plain.example.com/">Old site</a>
    <button aria-expanded="false" onclick="document.querySelector('#menu').hidden=false;fetch('/menu-log',{method:'POST'})">Menu</button>
    <div id="menu" hidden><a href="/sale">Sale</a></div>
    <iframe src="/frame"></iframe>
    <script>
      window.seen = { socket: typeof WebSocket, popup: String(window.open("/popup")) };
      fetch("https://10.0.0.1/inside").then(() => { seen.private = "open" }, () => { seen.private = "blocked" });
      fetch("/api/stock");
      setTimeout(() => document.body.append(JSON.stringify(seen)), 400);
    </script>`,
  ),
  "/chairs": html("Chairs", `<h1>Chairs</h1><ul><li>Oak chair <button>Buy</button></li></ul>`),
  "/frame": html("Frame", `<script>fetch("https://192.168.1.1/frame")</script>`),
  "/contact": html(
    "Contact",
    `<form action="/contact" method="post"><input type="hidden" name="csrf" value="t1">
    <label>Email <input name="email" type="email"></label>
    <label>Topic <select name="topic"><option value="s">Sales</option><option value="h">Help</option></select></label>
    <label>Message <textarea name="message"></textarea></label>
    <label><input type="checkbox" name="copy"> Send me a copy</label>
    <label>Upload <input type="file" name="file"></label>
    <button>Send message</button></form>
    <script>window.touch = () => { document.querySelector("form").action = "/elsewhere" }</script>`,
  ),
  "/reacts": html(
    "Reacts",
    `<form action="/contact" method="post"><label>Name <input name="name" oninput="this.form.to.value='changed'"></label>
    <label>To <input name="to" value="sales"></label><button>Send</button></form>`,
  ),
  "/draft": html(
    "Draft",
    `<form action="/contact" method="post"><textarea name="terms">${"a".repeat(310)}</textarea><button>Send</button></form>`,
  ),
  "/login": html(
    "Sign in",
    `<form action="/login" method="post"><label>User <input name="user"></label>
    <label>Password <input type="password" name="pw" value="prefilled-secret"></label>
    <label>One-time code <input name="otp" value="123456"></label><button>Sign in</button></form>`,
  ),
};

/** Status, content type and headers of the site's answer. Signed-in state is one cookie. */
export function answer({ method, url }: SiteRequest, signedIn: boolean) {
  const { pathname } = new URL(url);
  const headers: Record<string, string> = { "content-type": "text/html; charset=utf-8" };
  if (pathname === "/private-redirect")
    return { status: 302, headers: { location: "https://127.0.0.1/admin" }, body: "" };
  if (pathname === "/login" && method === "POST")
    return {
      status: 303,
      headers: { location: "/account?token=in-url", "set-cookie": "session=1; Path=/; Secure" },
      body: "",
    };
  if (pathname === "/account")
    return {
      status: 200,
      headers,
      body: html("Account", signedIn ? "Welcome back" : "Signed out"),
    };
  if (method === "POST") return { status: 200, headers, body: html("Sent", "Thank you") };
  const body = pages[pathname];
  return { status: body ? 200 : 404, headers, body: body ?? html("Not found", "Nothing here") };
}

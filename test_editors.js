const fixture = document.querySelector("#lab"),
  rows = document.querySelector("tbody");
let submissions = 0;
fixture.onsubmit = (e) => {
  e.preventDefault();
  submissions++;
};
const setup = '<rich-textarea><div id="quill"></div></rich-textarea>';
const plain = "<input-area-v2><textarea></textarea></input-area-v2>";
const expectedURL = "https://gemini.google.com/app/fictional";
const multi = "第一行 <b>plain</b>\n\n  two spaces & 🙂";
const text = "def hello():\n    print('hello')\n    return 0\n";
const tests = [
  ["simple", "Release notes"],
  ["mixed CJK", multi],
  ["trailing line feed", text],
  [
    "code with fences",
    "Review this\n\n" +
      String.fromCharCode(96).repeat(3) +
      "python\n" +
      text +
      String.fromCharCode(96).repeat(3),
  ],
  ["tabs", "def greeting():\n\treturn 'Guest'"],
  ["blank edges", "\n\n  Now\n\n"],
  ["crlf", "ABC\r\n\r\n  DEF"],
  ["whitespace only", "  \n ", "empty"],
  ["link", "https://example.org/demo?a=1&b=2"],
  ["markdown shortcuts", "# Heading\n1. sample\n- line\n> text"],
  ["html", '<img src="/never"><b>hello</b>'],
  ["emoji", "⚙️ Work 🧑‍💻 结束"],
  ["nonbreaking", "A\u00a0B\u00a0\u00a0C"],
  ["repeated spaces", "   a    b   "],
  ["existing", text, "occupied"],
  ["editor changes on focus", text, "changed"],
  ["visibility hidden", text, "unavailable"],
  ["disabled ancestor", text, "unavailable"],
  ["zero opacity", text, "unavailable"],
  ["plain multi", multi],
  ["plain CRLF", "first\r\nsecond"],
  ["plain existing", text, "occupied"],
  ["plain multiple", text, "unavailable"],
  ["plain maxlength", text, "length"],
  ["readonly", text, "unavailable"],
  ["composition placeholder", text, "occupied"],
  ["invisible ancestor", text, "unavailable"],
  ["empty paragraphs", text, "occupied"],
  ["plain focus changes URL", text, "changed"],
  ["plain focus adds field", text, "changed"],
  ["plain focus disables", text, "changed"],
  ["plain focus reduces limit", text, "changed"],
  ["plain exactly at limit", "🦊abc"],
  ["plain hidden sibling", text],
  ["plain input moves thread", text, "check"],
  ["plain input replaces editor", text, "check"],
  ["plain deferred reset", text, "check"],
  ["plain input creates second field", text, "check"],
  ["plain disabled fieldset", text, "unavailable"],
  ["read-only ancestor", text, "unavailable"],
];
const pause = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
async function test(location) {
  /*DRAFT*/
  document.querySelector("#again").disabled = true;
  const status = document.querySelector("#status");
  submissions = 0;
  status.textContent = " Running…";
  rows.replaceChildren();
  let okCount = 0;
  for (const [name, value, expect = "inserted"] of tests) {
    location.href = expectedURL;
    const isPlain = name.startsWith("plain") || name === "readonly";
    fixture.innerHTML = isPlain ? plain : setup;
    let q;
    if (!isPlain) q = new Quill("#quill", { modules: { toolbar: false }, theme: null });
    const input = isPlain ? fixture.querySelector("textarea") : q.root;
    const owner = fixture.firstElementChild;
    const read = () => (isPlain ? input.value : q.getText().slice(0, -1));
    if (name === "existing") q.setText("An unsent message");
    if (name === "plain existing") input.value = "Pending text";
    if (name === "composition placeholder") q.setText("\u200b");
    if (name === "empty paragraphs") q.setText("\n\n\n");
    if (name === "editor changes on focus")
      input.addEventListener("focus", () => q.setText("restored"));
    if (name === "plain focus changes URL")
      input.onfocus = () => (location.pathname = "/app/other");
    if (name === "plain focus adds field")
      input.onfocus = () => owner.append(document.createElement("textarea"));
    if (name === "plain maxlength") input.maxLength = 5;
    if (name === "plain multiple") owner.append(document.createElement("textarea"));
    if (name === "visibility hidden") input.style.visibility = "hidden";
    if (name === "zero opacity") owner.style.opacity = "0";
    if (name === "invisible ancestor") owner.style.display = "none";
    if (name === "disabled ancestor") owner.setAttribute("aria-disabled", "true");
    if (name === "readonly") input.readOnly = true;
    if (name === "plain focus disables") input.onfocus = () => (input.disabled = true);
    if (name === "plain focus reduces limit") input.onfocus = () => (input.maxLength = 5);
    if (name === "plain exactly at limit") input.maxLength = 5;
    if (name === "plain hidden sibling") {
      const sibling = document.createElement("textarea");
      sibling.hidden = true;
      owner.append(sibling);
    }
    if (name === "plain input moves thread")
      input.oninput = () => (location.pathname = "/app/next");
    if (name === "plain input replaces editor")
      input.oninput = () => input.replaceWith(document.createElement("textarea"));
    if (name === "plain deferred reset")
      input.oninput = () => queueMicrotask(() => (input.value = ""));
    if (name === "plain input creates second field")
      input.oninput = () => owner.append(document.createElement("textarea"));
    if (name === "plain disabled fieldset") {
      const group = document.createElement("fieldset");
      group.disabled = true;
      fixture.append(group);
      group.append(owner);
    }
    if (name === "read-only ancestor") owner.setAttribute("aria-readonly", "true");
    const before = read();
    let inputEvents = 0;
    input.addEventListener("input", () => inputEvents++);
    const reported = await insertGeminiDraft(expectedURL, value);
    await pause();
    const after = read(),
      normalized = (s) => s.replaceAll("\r\n", "\n").replaceAll("\u00a0", " ");
    const match = normalized(after) === normalized(value);
    const pass =
      reported === expect &&
      (expect === "inserted"
        ? match && inputEvents && !input.querySelector("img,b,strong,a")
        : expect === "check"
          ? inputEvents === 1
          : !inputEvents &&
            (name === "editor changes on focus" ? after === "restored" : after === before));
    if (pass && !submissions) okCount++;
    const tr = rows.insertRow();
    if (!pass) tr.className = "fail";
    for (const message of [
      name,
      reported,
      pass && !submissions ? "PASS" : "FAIL",
      pass ? "" : JSON.stringify(after).slice(0, 133),
    ])
      tr.insertCell().textContent = message;
  }
  status.textContent =
    " Complete · " +
    okCount +
    " / " +
    tests.length +
    " · submissions " +
    submissions +
    " · Quill " +
    Quill.version;
  document.querySelector("#again").disabled = false;
}
const run = () =>
  test(new URL(expectedURL)).catch((e) => {
    document.querySelector("#status").textContent = "Error " + e;
  });
document.querySelector("#again").onclick = run;
run();

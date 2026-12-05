"use strict";

const app = document.querySelector("#app");
let profile;
const fmt = new Intl.NumberFormat("ru-RU", { style: "currency", currency: "RUB",
  minimumFractionDigits: 0, maximumFractionDigits: 2 });
const times = new Intl.DateTimeFormat("ru-RU", { hour: "2-digit", minute: "2-digit" });
const rub = kopecks => fmt.format(kopecks / 100);
const statuses = {
  OPEN: "Диалог", DRAFT: "На подтверждении", PENDING: "Ждёт оплаты",
  PAID: "Оплачено", CANCELED: "Платёж отменён", REVIEW: "Проверка мастерской",
  PAYMENT_CREATION_UNKNOWN: "Результат уточняется"
};
const tones = { PAID: "paid", PENDING: "pending", CANCELED: "pending" };
const steps = ["Приёмка", "Диагностика", "Согласование", "Оплата", "Ремонт"];
const samples = [
  ["Диагностика", "Что показала диагностика?"],
  ["Выбрать разъём", "Разъём меняйте. Батарею оставьте как есть. Тысячу за диагностику я уже платил."],
  ["Ограничить бюджет", "Давайте заменим разъём, если весь ремонт уложится в 3 000 ₽."]
];

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}
const a = (text, href, className = "") => el("a", { textContent: text, href, className });
const span = (text, className = "") => el("span", { textContent: text, className });
const p = (text, className = "") => el("p", { textContent: text, className });
const h = (tag, text) => el(tag, { textContent: text });
const code = text => el("code", { textContent: text });
const art = (name, width, height = width) => el("img", { src: "/assets/" + name + ".svg",
  alt: "", width, height });

function button(text, fn, className = "secondary") {
  const control = el("button", { textContent: text, type: "button", className });
  control.onclick = async () => {
    control.disabled = true;
    try { await fn(); } catch (error) { notify(error); } finally { control.disabled = false; }
  };
  return control;
}

async function api(path, body) {
  const response = await fetch(path, body === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

function notify(error) {
  const region = app.querySelector("[role=alert]") || app.appendChild(
    el("p", { className: "error", role: "alert" }));
  region.textContent = error.message;
}

function intro(title, subtitle) {
  return el("div", { className: "intro" }, h("h1", title), subtitle);
}

function caseIntro(title, item) {
  return intro(title, el("p", { className: "case-meta" }, span(item.device), code(item.id.slice(0, 8))));
}

function status(state, label = statuses[state]) {
  return el("span", { className: "status" }, art(tones[state] || "review", 6), span(label));
}

function progress(active, compact = false) {
  return el("section", { className: "progress", ariaLabel: "Этапы ремонта" },
    el("ol", { className: compact ? "progress-dots" : "progress-steps" },
      ...steps.map((step, index) => {
        const done = index < active;
        const current = index === active;
        const item = el("li", { className: current ? "current" : done ? "complete" : "",
          ariaLabel: step });
        if (current) item.setAttribute("aria-current", "step");
        if (compact) {
          const image = art(current ? "step-active" : done ? "step-done" : "step-later",
            current ? 8 : 6);
          item.append(image);
        } else {
          item.append(span(done ? "✓" : current ? "●" : String(index + 1), "step-marker"),
            span(step, "step-name"));
        }
        return item;
      })),
    ...(compact ? [p("Этап " + (active + 1) + " из 5 · " + steps[active], "stage-caption")] : []));
}

async function landing() {
  app.className = "landing shell";
  app.append(intro("Приёмная мастерской", p(profile.subtitle)));
  if (profile.mode !== "mock") {
    app.append(p("Откройте ссылку на вашу заявку, выданную мастерской."));
    return;
  }
  app.append(el("section", { className: "landing-panel" }, h("h2", "Демо ремонта ноутбука"),
    p("Уточните диагноз и выберите работу. Мастерская получит наряд после проверки оплаты."),
    button("Открыть демо-чат", async () => {
      const result = await api("/api/c", { ...profile.demo, rules: profile.rules, demo: true });
      location.assign("/c/" + result.id);
    }, "primary")));
}

function input(label, name, value = "", multiline = false) {
  const control = el(multiline ? "textarea" : "input", { name, value, rows: multiline ? 3 : undefined });
  return el("label", {}, label, control);
}

function row(container, item = {}) {
  const fragment = document.querySelector("#row").content.cloneNode(true);
  const fields = fragment.querySelector(".fields");
  const source = fragment.querySelector("[name=catalog_id]");
  const name = fragment.querySelector("[name=name]");
  const keyword = fragment.querySelector("[name=keyword]");
  const price = fragment.querySelector("[name=price]");
  const catalog = profile.catalog || [];
  source.append(el("option", { value: "", textContent: "Вручную" }),
    ...catalog.map(entry => el("option", { value: entry.id,
      textContent: entry.name + " · " + rub(entry.cents) })));
  const fill = entry => {
    name.value = entry.name || "";
    keyword.value = entry.keyword || "";
    price.value = entry.cents ? entry.cents / 100 : "";
    name.readOnly = keyword.readOnly = price.readOnly = Boolean(source.value);
    fields.classList.toggle("has-catalog", Boolean(source.value));
  };
  source.value = item.catalog_id || "";
  fill(catalog.find(entry => entry.id === source.value) || item);
  source.onchange = () => fill(catalog.find(entry => entry.id === source.value) || {});
  fields.querySelector("button").onclick = () => { if (container.children.length > 1) fields.remove(); };
  container.append(fragment);
}

function orderSummary(item) {
  return el("article", { className: "order-summary" },
    el("div", { className: "order-top" }, h("h3", "Оплаченный наряд"), code(item.order.number)),
    el("div", { className: "order-body" },
      el("div", {}, p(item.confirmed.items.map(work => work.name).join(", ")),
        p(item.device + " · диагностика зачтена", "hint")),
      el("div", { className: "order-money" }, el("strong", { className: "amount",
        textContent: rub(item.confirmed.due) }),
        status("PAID", item.mode === "mock" ? "Оплачено в симуляторе" : "Оплачено ЮKassa"))));
}

async function workshop() {
  app.className = "shell workspace";
  const demo = profile.mode === "mock" ? profile.demo : {};
  const rows = el("div", { className: "rows" });
  (demo.items || [{}]).forEach(item => row(rows, item));
  const form = el("form", { className: "side work-form" }, h("h2", "Новая заявка"),
    input("Устройство", "device", demo.device), input("Диагноз мастера", "diagnosis", demo.diagnosis, true),
    el("div", { className: "section-head" }, h("h3", "Работы"),
      button("+ Добавить", () => { if (rows.children.length < 8) row(rows); }, "quiet")),
    rows,
    input("Оплаченная диагностика, ₽", "deposit", demo.deposit ? demo.deposit / 100 : ""),
    ...(profile.mode === "live" ? [input("ID платежа за диагностику", "deposit_id")] : []),
    input("Правило оплаты", "rules", profile.rules, true),
    el("button", { type: "submit", className: "primary", textContent: "Создать заявку" }));
  const outcome = el("p", { role: "status", className: "form-outcome" });
  const errors = el("p", { role: "alert", className: "error" });
  form.append(outcome, errors);
  const list = el("div");
  async function refresh() {
    const cases = await api("/api/workshop");
    const paid = cases.filter(item => item.order);
    const table = el("table", { ariaLabel: "Заявки мастерской" },
      el("thead", {}, el("tr", {}, ...["Заказ", "Устройство и неисправность", "Статус", "Сумма"]
        .map(label => el("th", { scope: "col", textContent: label })))),
      el("tbody", {}, ...cases.map(item => el("tr", {},
        el("td", { className: "case-number" }, a(item.id.slice(0, 8), "/c/" + item.id)),
        el("td", {}, el("strong", { textContent: item.device }), p(item.diagnosis || "", "hint")),
        el("td", {}, status(item.state, item.clarifying ? "Уточнение" : statuses[item.state]),
          p("create_payment: " + item.create_calls, "hint log-count"),
          ...(item.state === "PAYMENT_CREATION_UNKNOWN" && item.attempt ?
            [p(item.attempt.description, "hint")] : [])),
        el("td", { className: "amount" }, item.due == null ? "—" : rub(item.due))))));
    list.replaceChildren(el("section", {},
      el("div", { className: "section-head" }, h("h2", "Все заявки"), button("Обновить", refresh, "quiet")),
      ...(cases.length ? [el("div", { className: "table-wrap", tabIndex: 0 }, table)] :
        [p("Заявок пока нет.", "hint")]), ...paid.map(orderSummary)));
  }
  form.onsubmit = async event => {
    event.preventDefault();
    errors.textContent = "";
    const submit = form.querySelector("[type=submit]");
    submit.disabled = true;
    try {
      const data = Object.fromEntries(new FormData(form));
      const items = [...rows.children].map(line => Object.fromEntries([...line.querySelectorAll("input,select")]
        .map(control => [control.name, control.value])));
      for (const item of items) item.cents = Math.round(Number(item.price) * 100);
      const result = await api("/api/c", { ...data, items, deposit: Math.round(Number(data.deposit) * 100) });
      outcome.replaceChildren(a("Открыть чат клиента", "/c/" + result.id));
      await refresh();
    } catch (error) { notify(error); } finally { submit.disabled = false; }
  };
  app.append(el("div", { className: "column" },
    intro("Заявки", p("Диагностика, согласование и оплата ремонта")), list), form);
  await refresh();
}

function total(label, value, primary = false) {
  return el("div", { className: primary ? "total due" : "total" }, span(label),
    el("strong", { textContent: value, className: "amount" }));
}

function receipt(state, compact = false) {
  const estimate = state.confirmed || state.draft;
  const items = estimate?.items || [];
  const selected = new Set(items.map(item => item.id));
  const lines = compact ? items : state.items;
  return el("section", { className: "receipt" },
    el("div", { className: "section-head receipt-head" }, h("h2", "Смета"),
      status(state.state, state.clarification ? "Уточнение" : statuses[state.state])),
    el("ul", { className: "receipt-lines" }, ...lines.map(item => {
      const selectedItem = selected.has(item.id);
      const deferred = estimate && !selectedItem;
      return el("li", { className: deferred ? "deferred" : "" },
        total(item.name, rub(item.cents)),
        ...(!compact && estimate ? [p(selectedItem ? "Включено в ремонт" : "Отложено", "hint")] : []));
    })),
    ...(estimate ? [el("div", { className: "receipt-totals" },
      ...(!compact ? [total("Выбранные работы", rub(estimate.total))] : []),
      total("Зачёт диагностики", (estimate.credit ? "−" : "") + rub(estimate.credit)),
      total(state.state === "PAID" ? "Оплачено" : "К доплате", rub(estimate.due), true))] : []));
}

function messageBubble(message) {
  const incoming = message.role === "agent";
  const time = message.at ? new Date(message.at) : null;
  return el("article", { className: incoming ? "message incoming" : "message outgoing",
    ariaLabel: incoming ? "Приёмщик" : "Вы" },
    ...(incoming ? [el("span", { className: "avatar", ariaHidden: "true" }, "М")] : []),
    el("div", { className: "bubble" }, p(message.text),
      ...(time && Number.isFinite(time.getTime()) ? [el("time", { dateTime: message.at,
        textContent: times.format(time) })] : [])));
}

async function client(id) {
  const apiPath = "/api/c/" + id;
  let state = await api(apiPath);
  const errors = el("p", { role: "alert", className: "error" });
  const canViewPayment = () => Boolean(state.confirmed && !["OPEN", "DRAFT"].includes(state.state));
  const isPayment = () => canViewPayment() && new URLSearchParams(location.search).get("view") === "payment";
  function navigate(payment) {
    const url = location.pathname + (payment ? "?view=payment" : "");
    history.pushState(null, "", url);
    render();
    window.scrollTo(0, 0);
  }
  async function act(action, data = {}) {
    errors.textContent = "";
    try {
      state = await api(apiPath + "/" + action, data);
    } catch (error) {
      // Preserve current input unless the server has already advanced the order.
      try {
        const latest = await api(apiPath);
        if (latest.rev !== state.rev) { state = latest; render(); }
      } catch { /* The original error remains more useful. */ }
      throw error;
    }
    if (action === "confirm" && canViewPayment()) navigate(true);
    else render();
  }

  function paymentActions() {
    const panel = el("section", { className: "pay-actions" });
    if (state.state === "PENDING") {
      const mock = state.mode === "mock";
      panel.append(h("h2", mock ? "Тестовая оплата" : "Оплата через ЮKassa"));
      if (mock) {
        panel.append(p(state.mock_paid ? "Оплата симулирована. Проверьте статус." :
          "Тестовый платёж. Списаний не будет.", "hint"));
        if (!state.mock_paid) panel.append(button("Оплатить " + rub(state.confirmed.due),
          () => act("simulate"), "primary pay-button"));
      } else if (state.payment?.url) {
        const link = a("Оплатить " + rub(state.confirmed.due), state.payment.url, "primary pay-button");
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        panel.append(p("После оплаты вернитесь к заявке и проверьте статус.", "hint"), link);
      }
      panel.append(button("Проверить оплату", () => act("check")));
    } else if (state.state === "PAID") {
      panel.append(h("h2", "Оплата подтверждена"),
        p("Наряд " + state.order.number + " передан в мастерскую."));
    } else {
      panel.append(h("h2", statuses[state.state]), p("Мастерская проверит состояние платежа.", "hint"),
        button("Обновить статус", async () => { state = await api(apiPath); render(); }));
    }
    panel.append(button("Вернуться в чат", () => navigate(false)));
    return panel;
  }

  function clientActions() {
    const aside = el("aside", { className: "side estimate", id: "estimate" }, receipt(state));
    if (state.state === "DRAFT") {
      const contact = el("input", { placeholder: "Email или телефон", maxLength: 150 });
      if (profile.receipt && state.mode === "live") aside.append(el("label", {}, "Контакт для чека", contact));
      const name = state.draft.items.length === 1 ? state.draft.items[0].name : "выбранные работы";
      aside.append(button(state.draft.items.length === 1 && name.startsWith("Замена ")
        ? "Подтвердить замену" : "Подтвердить работы",
        () => act("confirm", { draft_id: state.draft.id, contact: contact.value }), "primary"));
      aside.lastElementChild.ariaLabel = "Подтвердить: " + name + " · " + rub(state.draft.due);
      aside.append(p("Оплата отдельным шагом через ЮKassa", "hint payment-note"));
    } else if (canViewPayment()) {
      aside.append(button(state.state === "PENDING" ? "Перейти к оплате" : "Посмотреть платёж",
        () => navigate(true), "primary"));
    }
    return aside;
  }

  function composer() {
    const footer = el("div", { className: "chat-footer" });
    const text = el("textarea", { placeholder: "Сообщение", required: true,
      maxLength: 1000, rows: 1, ariaLabel: "Сообщение приёмщику" });
    const send = el("button", { textContent: "↑", type: "submit", className: "send",
      ariaLabel: "Отправить", title: "Отправить" });
    const form = el("form", { className: "composer" }, text, send);
    const submit = async line => {
      send.disabled = true;
      try { await act("message", { text: line }); } catch (error) { notify(error); }
      finally { send.disabled = false; }
    };
    form.onsubmit = event => {
      event.preventDefault();
      if (text.value.trim() && !send.disabled) void submit(text.value);
    };
    text.onkeydown = event => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing && !send.disabled) {
        event.preventDefault();
        form.requestSubmit();
      }
    };
    if (state.clarification?.kind === "budget_scope") {
      footer.append(el("div", { className: "quick-replies" },
        button("На всю работу", () => submit("Лимит на всю работу.")),
        button("На доплату", () => submit("Лимит на доплату."))));
    } else if (state.mode === "mock" && state.demo) {
      const demo = el("details", { className: "demo-prompts" },
        el("summary", {}, "Демо-реплики"),
        el("div", { className: "quick-replies" },
          ...samples.map(([label, sample]) => button(label, () => { text.value = sample; text.focus(); }))));
      footer.append(demo);
    }
    footer.append(form);
    return footer;
  }

  function render() {
    if (isPayment()) {
      app.className = "payment-view";
      const step = state.state === "PAID" ? 4 : 3;
      app.replaceChildren(el("div", { className: "pay-top" }, caseIntro("Оплата ремонта", state),
        progress(step, true)), el("div", { className: "side payment-summary" }, receipt(state, true)),
        errors, paymentActions());
      return;
    }
    app.className = "shell workspace client-workspace";
    const log = el("div", { className: "timeline", role: "log", ariaLabel: "Сообщения", tabIndex: 0 },
      ...state.messages.map(messageBubble));
    const heading = el("div", { className: "chat-intro" }, caseIntro("Согласование ремонта", state),
      caseIntro("Чат приёмной", state));
    const quickEstimate = a("Смета" + (state.draft ? " · " + rub(state.draft.due) : ""), "#estimate",
      "secondary estimate-jump");
    app.replaceChildren(el("section", { className: "column conversation" },
      heading, progress(canViewPayment() ? (state.state === "PAID" ? 4 : 3) : 2),
      el("div", { className: "chat-person" },
        el("span", { className: "avatar", ariaHidden: "true" }, "М"),
        el("div", {}, h("h2", "Приёмщик"), p(state.clarification ? "Уточнение сметы" :
          "Мастерская " + profile.name, "hint")), quickEstimate),
      log, errors, ...(["OPEN", "DRAFT"].includes(state.state) ? [composer()] : [])),
      clientActions());
    log.scrollTop = log.scrollHeight;
  }
  window.addEventListener("popstate", render);
  document.body.classList.add("client-page");
  render();
}

(async () => {
  try {
    profile = await api("/api/profile");
    document.querySelector("#brand").textContent = profile.name;
    document.querySelector("#mode").textContent = profile.mode === "mock" ? "Симулятор ЮKassa" : "Тестовый MCP ЮKassa";
    document.title = profile.name + " · Приёмная";
    const section = location.pathname === "/workshop" ? "workshop" : "client";
    document.querySelector('[data-section="' + section + '"]').setAttribute("aria-current", "page");
    app.replaceChildren();
    if (section === "workshop") await workshop();
    else if (location.pathname.startsWith("/c/")) await client(location.pathname.split("/")[2]);
    else await landing();
  } catch (error) { notify(error); }
})();

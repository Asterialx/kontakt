"use strict";

const app = document.querySelector("#app");
let profile;
let currentScreen;
let currentRoute;
let navigation = 0;
history.scrollRestoration = "manual";
const fmt = new Intl.NumberFormat("ru-RU", { style: "currency", currency: "RUB",
  minimumFractionDigits: 0, maximumFractionDigits: 2 });
const times = new Intl.DateTimeFormat("ru-RU", { hour: "2-digit", minute: "2-digit" });
const rub = kopecks => fmt.format(kopecks / 100);
const statuses = {
  OPEN: "Диалог", DRAFT: "На подтверждении", PENDING: "Ждёт оплаты",
  PAID: "Оплачено", CANCELED: "Платёж отменён", REVIEW: "На проверке",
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

function disclosure(title, className, ...content) {
  return el("details", { className: "disclosure " + className },
    el("summary", { className: "disclosure-summary" },
      el("span", { className: "disclosure-icon", ariaHidden: "true" }),
      span(title),
      el("span", { className: "disclosure-chevron", ariaHidden: "true" })),
    ...content);
}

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

async function openPage(href, { push = true, focus = true } = {}) {
  const url = new URL(href, location.href);
  const request = ++navigation;
  const caseId = url.pathname.match(/^\/c\/([a-f0-9]{32})$/)?.[1];
  const section = url.pathname === "/workshop" ? "workshop" : "client";
  app.setAttribute("aria-busy", "true");
  try {
    let screen = currentScreen;
    if (url.pathname !== currentRoute) {
      screen = el("div", { className: "screen" });
      if (caseId) await client(caseId, screen);
      else if (section === "workshop") await workshop(screen);
      else await landing(screen);
    }
    if (request !== navigation) return;
    if (push && url.href !== location.href) {
      history.replaceState({ scrollY: window.scrollY }, "");
      history.pushState({ scrollY: 0 }, "", url);
    }
    if (screen !== currentScreen) {
      currentScreen = screen;
      currentRoute = url.pathname;
      app.replaceChildren(screen);
    }
    screen.showLocation?.(url);
    for (const link of document.querySelectorAll("nav [data-section]")) {
      if (link.dataset.section === section) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }
    const heading = [...screen.querySelectorAll("h1")].find(node => !node.closest("[hidden]"));
    document.title = profile.name + " · " + (heading?.textContent || "Приёмная");
    if (focus && heading) {
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    }
    window.scrollTo({ top: push ? 0 : (history.state?.scrollY || 0), behavior: "instant" });
    if (url.hash === "#estimate") screen.querySelector("#estimate")?.scrollIntoView();
  } finally {
    if (request === navigation) app.removeAttribute("aria-busy");
  }
}

document.addEventListener("click", event => {
  const link = event.target.closest("a[href]");
  if (!link || link.target || link.hasAttribute("download") || event.defaultPrevented ||
      event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const url = new URL(link.href);
  if (url.origin !== location.origin || url.hash ||
      !/^(?:\/|\/workshop|\/c\/[a-f0-9]{32})$/.test(url.pathname)) return;
  event.preventDefault();
  if (url.href !== location.href) openPage(url).catch(notify);
});
window.addEventListener("popstate", () => {
  if (location.hash === "#estimate" && location.pathname === currentRoute) return;
  openPage(location.href, { push: false }).catch(notify);
});

function intro(title, subtitle) {
  return el("div", { className: "intro" }, h("h1", title), subtitle);
}

function caseIntro(title, item) {
  return intro(title, el("p", { className: "case-meta" }, span(item.device),
    span("Заявка"), code(item.id.slice(0, 8))));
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

async function landing(screen) {
  screen.classList.add("landing", "shell");
  screen.append(intro("Приёмная мастерской", p(profile.subtitle)));
  if (profile.mode !== "mock") {
    screen.append(p("Откройте ссылку на вашу заявку, выданную мастерской."));
    return;
  }
  screen.append(el("section", { className: "landing-panel" }, h("h2", "Проверить со стороны клиента"),
    p("Откройте готовую заявку: спросите о диагнозе, выберите ремонт и проверьте тестовую оплату."),
    button("Открыть демо-чат", async () => {
      const result = await api("/api/c", { ...profile.demo, rules: profile.rules, demo: true });
      await openPage("/c/" + result.id);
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
  const syncRemove = () => {
    const onlyOne = container.children.length <= 1;
    for (const btn of container.querySelectorAll(".remove")) btn.disabled = onlyOne;
  };
  source.value = item.catalog_id || "";
  fill(catalog.find(entry => entry.id === source.value) || item);
  source.onchange = () => fill(catalog.find(entry => entry.id === source.value) || {});
  fields.querySelector("button").onclick = () => {
    if (container.children.length > 1) { fields.remove(); syncRemove(); }
  };
  container.append(fragment);
  syncRemove();
}

function orderSummary(item) {
  const quotes = Object.values(item.confirmed?.evidence || {}).filter(Boolean);
  const card = el("article", { className: "order-summary order-clickable", tabIndex: 0,
    ariaLabel: "Открыть диалог наряда " + item.order.number },
    el("div", { className: "order-top" }, h("h3", "Оплаченный наряд"),
      el("div", { className: "order-meta" }, code(item.order.number),
        a("Открыть диалог", "/c/" + item.id, "order-link"))),
    el("div", { className: "order-body" },
      el("div", {}, p(item.confirmed.items.map(work => work.name).join(", ")),
        p(item.device + " · диагностика зачтена", "hint"),
        ...(quotes.length ? [p("Фраза клиента: «" + quotes.join("», «") + "»", "hint")] : [])),
      el("div", { className: "order-money" }, el("strong", { className: "amount",
        textContent: rub(item.confirmed.due) }),
        status("PAID", item.mode === "mock" ? "Оплачено в симуляторе" : "Оплачено ЮKassa"))));
  card.onclick = event => {
    if (!event.target.closest("a")) openPage("/c/" + item.id).catch(notify);
  };
  card.onkeydown = event => {
    if ((event.key === "Enter" || event.key === " ") && !event.target.closest("a")) {
      event.preventDefault();
      openPage("/c/" + item.id).catch(notify);
    }
  };
  return card;
}

async function workshop(screen) {
  screen.classList.add("shell", "workspace");
  const demo = profile.mode === "mock" ? profile.demo : {};
  const rows = el("div", { className: "rows" });
  (demo.items || [{}]).forEach(item => row(rows, item));
  const depositInput = input("Оплаченная диагностика, ₽", "deposit", demo.deposit ? demo.deposit / 100 : "");
  const depositNumber = Object.assign(depositInput.querySelector("input"), { type: "number", min: "0", step: "0.01", placeholder: "0" });
  const depositIdInput = profile.mode === "live" ? input("ID платежа за диагностику", "deposit_id") : null;
  const paymentPicker = profile.mode === "live" ? el("select", { ariaLabel: "Выбрать предоплату из ЮKassa" }) : null;
  if (paymentPicker && depositIdInput) {
    paymentPicker.onchange = () => {
      const opt = paymentPicker.selectedOptions[0];
      if (!paymentPicker.value) return;
      depositIdInput.querySelector("input").value = paymentPicker.value;
      depositNumber.value = Number(opt.dataset.cents || 0) / 100;
    };
  }
  const form = el("form", { className: "side work-form" }, h("h2", "Новая заявка"),
    input("Устройство", "device", demo.device), input("Диагноз мастера", "diagnosis", demo.diagnosis, true),
    el("div", { className: "section-head" }, h("h3", "Работы"),
      button("+ Добавить", () => { if (rows.children.length < 8) row(rows); }, "quiet")),
    rows,
    ...(paymentPicker ? [el("label", {}, "Предоплата из ЮKassa", paymentPicker)] : []),
    depositInput,
    ...(depositIdInput ? [depositIdInput] : []),
    input("Правило оплаты", "rules", profile.rules, true),
    el("button", { type: "submit", className: "primary", textContent: "Создать заявку" }));
  const outcome = el("div", { role: "status", className: "form-outcome" });
  const errors = el("p", { role: "alert", className: "error" });
  form.append(outcome, errors);
  const list = el("div");
  const audit = el("tbody");
  const details = disclosure("Журнал платежей", "audit",
    el("div", { className: "audit-content" },
      el("table", { className: "audit-table", ariaLabel: "Запросы на создание платежей" },
        el("thead", {}, el("tr", {},
          ...["Заявка", "Статус", "Запросы на создание"].map(label =>
            el("th", { scope: "col", textContent: label })))),
        audit)));
  const financeBody = el("div", { className: "finance-content" });
  const financePanel = disclosure("Финансы и возвраты", "audit finance-panel", financeBody);
  let financeLoaded = false;
  async function loadFinance() {
    financePanel.classList.add("is-loading");
    try {
      const fin = await api("/api/finance");
      financeLoaded = true;
      const metrics = el("div", { className: "finance-metrics" },
        el("div", { className: "metric" }, span("Поступления", "hint"), el("strong", { className: "amount", textContent: rub(fin.payments_cents) })),
        el("div", { className: "metric" }, span("Возвраты", "hint"), el("strong", { className: "amount", textContent: rub(fin.refunds_cents) })),
        el("div", { className: "metric" }, span("Итого чистыми", "hint"), el("strong", { className: "amount", textContent: rub(fin.net_cents) })));
      const rowsEl = el("tbody");
      for (const item of fin.payments) {
        const tr = el("tr", {});
        const receiptLabel = item.receipt_status ? "Чек: " + item.receipt_status : "—";
        const actionTd = el("td", {});
        if (fin.mode === "live" && item.refundable_cents > 0) {
          const refundBox = el("div", { className: "refund-box", hidden: true });
          const amt = el("input", { type: "number", min: "1", max: String(item.refundable_cents / 100), step: "0.01", value: String(item.refundable_cents / 100), ariaLabel: "Сумма возврата" });
          const reason = el("input", { value: "Возврат по заявке", maxLength: 250, ariaLabel: "Причина возврата" });
          const contact = el("input", { value: "buyer@example.com", maxLength: 150, ariaLabel: "Контакт для чека возврата" });
          const useClientCheck = el("input", { type: "checkbox", disabled: !item.client_contact });
          let customContact = contact.value;
          useClientCheck.onchange = () => {
            if (useClientCheck.checked && item.client_contact) {
              customContact = contact.value;
              contact.value = item.client_contact;
            } else {
              contact.value = customContact || "buyer@example.com";
            }
          };
          const useClientRow = el("label", { className: "refund-client-check" },
            useClientCheck,
            span(item.client_contact ? `Выбрать почту клиента (${item.client_contact})` : "Почта клиента не сохранена", "hint"));
          const toggleBtn = button("Вернуть", () => { refundBox.hidden = !refundBox.hidden; }, "quiet");
          const confirmBtn = button("Подтвердить возврат", async () => {
            await api("/api/refund", {
              payment_id: item.id,
              cents: Math.round(Number(amt.value) * 100),
              reason: reason.value,
              contact: contact.value,
            });
            await refresh();
          }, "primary");
          refundBox.append(
            el("label", {}, "Сумма, ₽", amt),
            el("label", {}, "Причина", reason),
            ...(profile.receipt ? [el("label", {}, "Контакт для чека", contact), useClientRow] : []),
            confirmBtn);
          actionTd.append(toggleBtn, refundBox);
        } else {
          actionTd.append(span(item.refunded_cents ? "Возврат: " + rub(item.refunded_cents) : "—", "hint"));
        }
        tr.append(
          el("td", {}, code(item.id.slice(0, 8)), p(item.description, "hint")),
          el("td", {}, span(receiptLabel, "hint")),
          el("td", { className: "amount" }, rub(item.cents)),
          actionTd);
        rowsEl.append(tr);
      }
      const fTable = fin.payments.length
        ? el("div", { className: "table-wrap" }, el("table", { className: "finance-table" },
            el("thead", {}, el("tr", {}, ...["Платёж", "Чек", "Сумма", "Действие"].map(t => el("th", { scope: "col", textContent: t })))),
            rowsEl))
        : p("Успешных платежей пока нет.", "hint");
      financeBody.replaceChildren(metrics, fTable);
    } finally {
      financePanel.classList.remove("is-loading");
    }
  }
  financePanel.ontoggle = () => {
    if (financePanel.open && !financeLoaded) loadFinance().catch(notify);
  };
  async function refresh() {
    const cases = await api("/api/workshop");
    if (financePanel.open) loadFinance().catch(() => {});
    if (paymentPicker) {
      api("/api/payments").then(payments => {
        const current = paymentPicker.value;
        paymentPicker.replaceChildren(
          el("option", { value: "", textContent: payments.length ? "Выбрать платёж из ЮKassa…" : "Успешных платежей пока нет" }),
          ...payments.map(item => {
            const opt = el("option", {
              value: item.id,
              textContent: `${rub(item.cents)} · ${item.description} (${item.id.slice(0, 8)})`,
            });
            opt.dataset.cents = String(item.cents);
            return opt;
          }));
        if (current) paymentPicker.value = current;
      }).catch(() => {});
    }
    const paid = cases.filter(item => item.order);
    const table = el("table", { ariaLabel: "Заявки мастерской" },
      el("thead", {}, el("tr", {}, ...["Заказ", "Устройство и неисправность", "Статус", "Сумма"]
        .map(label => el("th", { scope: "col", textContent: label })))),
      el("tbody", {}, ...cases.map(item => {
        const tr = el("tr", { className: "case-row" },
          el("td", { className: "case-number" }, el("a", { href: "/c/" + item.id,
            textContent: item.id.slice(0, 8), ariaLabel: "Открыть чат заявки " + item.id.slice(0, 8) })),
          el("td", {}, el("strong", { textContent: item.device }), p(item.diagnosis || "", "hint")),
          el("td", {}, status(item.state, item.clarifying ? "Уточнение" : statuses[item.state]),
            ...(item.review_reason ? [p(item.review_reason, "hint")] : [])),
          el("td", { className: "amount" }, item.due == null ? "—" : rub(item.due)));
        tr.onclick = event => {
          if (!event.target.closest("a")) openPage("/c/" + item.id).catch(notify);
        };
        return tr;
      })));
    audit.replaceChildren(...cases.map(item => {
      const trace = (item.mcp_trace || []).map(ev => ev === "deposit_refund_review" ? "возврат ⛔" : ev);
      return el("tr", {},
        el("th", { scope: "row" }, el("a", { href: "/c/" + item.id,
          textContent: item.id.slice(0, 8), ariaLabel: "Открыть чат заявки " + item.id.slice(0, 8) })),
        el("td", {}, status(item.state, item.clarifying ? "Уточнение" : statuses[item.state]),
          ...(item.attempt ? [p(item.attempt.description, "audit-reference")] : []),
          ...(trace.length ? [p("MCP: " + trace.join(" → "), "audit-reference")] : [])),
        el("td", { className: "audit-count" },
          el("strong", { textContent: item.create_calls }),
          span(item.mode === "mock" ? "Симулятор" : "ЮKassa", "audit-mode")));
    }));
    list.replaceChildren(...(cases.length ? [el("div", { className: "table-wrap", tabIndex: 0 }, table)] :
      [p("Пока заявок нет. Создайте первую справа или прокрутите до формы на телефоне.", "hint")]),
      ...paid.map(orderSummary), ...(cases.length ? [details] : []), financePanel);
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
      const clientUrl = location.origin + "/c/" + result.id;
      const copyBtn = button("Скопировать ссылку", async () => {
        await navigator.clipboard?.writeText(clientUrl);
        copyBtn.textContent = "Скопировано ✓";
      }, "quiet");
      outcome.replaceChildren(p("Заявка " + result.id.slice(0, 8) + " создана."),
        el("div", { className: "toolbar" },
          a("Открыть чат клиента", "/c/" + result.id, "secondary"), copyBtn));
      await refresh();
    } catch (error) { notify(error); } finally { submit.disabled = false; }
  };
  form.id = "new-case";
  screen.append(el("div", { className: "column" },
    intro("Мастерская", p("Создавайте заявки и проверяйте, какие работы оплачены.")),
    el("div", { className: "section-head" }, h("h2", "Заявки"),
      el("div", { className: "toolbar" }, a("К форме заявки", "#new-case", "secondary form-jump"),
        button("Обновить", refresh, "quiet"))), list), form);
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
    el("div", { className: "section-head receipt-head" }, h("h2", estimate ? "Смета" : "Варианты ремонта"),
      status(state.state, state.clarification ? "Уточнение" :
        state.state === "OPEN" ? "Выберите работы в чате" : statuses[state.state])),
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

async function client(id, screen) {
  const apiPath = "/api/c/" + id;
  let state = await api(apiPath);
  let shownMessages = 0;
  let busy = false;
  let displayedDraft;
  const canViewPayment = () => Boolean(state.confirmed && !["OPEN", "DRAFT"].includes(state.state));
  const selectPayment = payment => openPage("/c/" + id + (payment ? "?view=payment" : ""));
  const errors = el("p", { role: "alert", className: "error" });
  const replyStatus = p("", "reply-status");
  replyStatus.setAttribute("role", "status");
  const log = el("div", { className: "timeline", role: "log", ariaLabel: "Сообщения", tabIndex: 0 });
  const progressSlot = el("div", { className: "chat-progress" });
  const estimate = el("aside", { className: "side estimate", id: "estimate", tabIndex: -1 });
  const estimateJump = a("Варианты ремонта", "#estimate", "secondary estimate-jump");
  const caption = p("", "hint");
  const next = el("div", { className: "next-step" });
  const contact = el("input", { placeholder: "Email или телефон", maxLength: 150 });
  const text = el("textarea", { placeholder: "Спросите о ремонте", required: true,
    maxLength: 1000, rows: 1, ariaLabel: "Сообщение приёмщику" });
  const send = el("button", { textContent: "↑", type: "submit", className: "send",
    ariaLabel: "Отправить", title: "Отправить" });
  const form = el("form", { className: "composer" }, text, send);
  const scope = el("div", { className: "quick-replies" },
    button("На всю работу", () => submit("Лимит на всю работу.")),
    button("На доплату", () => submit("Лимит на доплату.")));
  const demo = disclosure("Примеры сообщений", "demo-prompts",
    el("div", { className: "quick-replies" },
      ...samples.map(([label, sample]) => button(label, () => { text.value = sample; text.focus(); }))));
  const footer = el("div", { className: "chat-footer" }, scope, demo, replyStatus, form);
  const chat = el("div", { className: "shell workspace client-workspace" },
    el("section", { className: "column conversation" },
      caseIntro("Чат по ремонту", state), progressSlot,
      el("div", { className: "chat-person" },
        el("span", { className: "avatar", ariaHidden: "true" }, "М"),
        el("div", {}, h("h2", "Приёмщик"), caption), estimateJump),
      log, footer, next), estimate);
  const payProgress = el("div");
  const payReceipt = el("div", { className: "side payment-summary" });
  const payActions = el("section", { className: "pay-actions" });
  const payHeading = caseIntro("Оплата ремонта", state);
  const pay = el("div", { className: "payment-view", hidden: true },
    el("div", { className: "pay-top" }, a("← К чату заявки", "/c/" + id, "back-link"),
      payHeading, payProgress), payReceipt, payActions);
  screen.append(chat, pay, errors);

  screen.showLocation = url => {
    const payment = canViewPayment() && url.searchParams.get("view") === "payment";
    chat.hidden = payment;
    pay.hidden = !payment;
    if (!payment && shownMessages === state.messages.length && log.scrollTop === 0)
      log.scrollTop = log.scrollHeight;
  };

  async function act(action, data = {}) {
    errors.textContent = "";
    try {
      state = await api(apiPath + "/" + action, data);
    } catch (error) {
      // Refresh only if the server advanced the case while the request was in flight.
      try {
        const latest = await api(apiPath);
        if (latest.rev !== state.rev) { state = latest; update(); }
      } catch { /* The original error remains more useful. */ }
      throw error;
    }
    update();
    if (action === "confirm" && canViewPayment() && screen.isConnected) await selectPayment(true);
  }

  async function submit(line) {
    if (busy) return;
    busy = true;
    const restoreFocus = document.activeElement === text || document.activeElement === send;
    const saved = text.value;
    text.value = "";
    text.readOnly = send.disabled = true;
    const pendingBubble = messageBubble({ role: "user", text: line.trim(), at: new Date().toISOString() });
    pendingBubble.classList.add("pending-bubble");
    log.append(pendingBubble);
    log.scrollTop = log.scrollHeight;
    replyStatus.textContent = "Приёмщик отвечает…";
    try {
      await act("message", { text: line });
      if (restoreFocus && !footer.hidden && screen.isConnected) text.focus({ preventScroll: true });
    } catch (error) {
      pendingBubble.remove();
      text.value = saved;
      notify(error);
    } finally {
      text.readOnly = send.disabled = busy = false;
      replyStatus.textContent = "";
    }
  }

  form.onsubmit = event => {
    event.preventDefault();
    if (text.value.trim() && !busy) void submit(text.value);
  };
  text.onkeydown = event => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing && !busy) {
      event.preventDefault();
      form.requestSubmit();
    }
  };

  function updatePayment(step) {
    payProgress.replaceChildren(progress(step, true));
    payReceipt.replaceChildren(receipt(state, true));
    payActions.replaceChildren();
    if (state.state === "PENDING" && state.mode === "mock") {
      payActions.append(h("h2", "Тестовая оплата"));
      if (!state.mock_paid) {
        payActions.append(p("Симуляция без списания денег.", "hint"),
          button("Симулировать оплату", () => act("simulate"), "primary"));
      } else {
        payActions.append(p("Оплата симулирована. Проверьте статус, чтобы мастерская получила наряд.", "hint"),
          button("Проверить оплату", () => act("check"), "primary"));
      }
    } else if (state.state === "PENDING") {
      payActions.append(
        el("div", { className: "pay-head" }, h("h2", "Оплата заказа"), span("ЮKassa", "yookassa-badge")));
      if (state.payment?.url) {
        const link = a("Оплатить " + rub(state.confirmed.due), state.payment.url, "primary pay-button");
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        payActions.append(p("Оплата откроется в новой вкладке. После оплаты вернитесь сюда и нажмите проверку.", "hint"), link);
      } else {
        payActions.append(p("Ссылка пока недоступна. Проверьте статус платежа.", "hint"));
      }
      payActions.append(button("Проверить оплату", () => act("check"), "secondary pay-check"));
    } else if (state.state === "PAID") {
      payActions.append(status("PAID", "Оплата подтверждена"),
        p("Наряд " + state.order.number + " передан в мастерскую."));
    } else {
      payActions.append(h("h2", statuses[state.state]),
        p("Мастерская проверит состояние платежа.", "hint"),
        button("Обновить статус", async () => { state = await api(apiPath); update(); }));
    }
  }

  function update() {
    const hasPayment = canViewPayment();
    const step = state.state === "PAID" ? 4 : hasPayment ? 3 : 2;
    if (progressSlot.dataset.step !== String(step)) {
      progressSlot.dataset.step = step;
      progressSlot.replaceChildren(progress(step));
    }
    caption.textContent = state.clarification ? "Уточнение сметы" : "Мастерская " + profile.name;
    const fresh = state.messages.slice(shownMessages);
    if (fresh.length) {
      log.querySelectorAll(".pending-bubble").forEach(node => node.remove());
      log.append(...fresh.map(messageBubble));
      shownMessages = state.messages.length;
      log.scrollTop = log.scrollHeight;
    }
    footer.hidden = (hasPayment && state.state !== "PAID") || state.state === "REVIEW";
    scope.hidden = state.state === "PAID" || state.clarification?.kind !== "budget_scope";
    demo.hidden = !scope.hidden || state.mode !== "mock" || !state.demo;
    text.placeholder = state.state === "PAID" ? "Спросите о заказе и готовности" : "Спросите о ремонте";
    estimateJump.textContent = state.draft ? "К смете · " + rub(state.draft.due)
      : hasPayment ? "Платёж" : "Варианты ремонта";
    estimateJump.href = hasPayment ? "/c/" + id + "?view=payment" : "#estimate";
    estimate.replaceChildren(receipt(state));
    next.replaceChildren();
    if (state.state === "DRAFT") {
      const draft = state.draft;
      if (displayedDraft !== draft.id) contact.value = "";
      displayedDraft = draft.id;
      if (profile.receipt && state.mode === "live")
        estimate.append(el("label", {}, "Контакт для чека", contact));
      const confirm = button("Подтвердить смету · " + rub(draft.due),
        () => act("confirm", { draft_id: draft.id, contact: contact.value }), "primary");
      confirm.ariaLabel = confirm.textContent + ". " + draft.items.map(item => item.name).join(", ");
      estimate.append(confirm, p("Далее — отдельный шаг оплаты.", "hint payment-note"));
      next.append(a("К смете · " + rub(draft.due), "#estimate", "secondary"));
    } else if (state.state === "REVIEW" && !hasPayment) {
      estimate.append(p("Мастерская проверяет доплату.", "hint"));
    } else if (hasPayment) {
      const linkText = state.state === "PENDING" ? "К оплате" : "Посмотреть платёж";
      next.append(status(state.state), a(linkText, "/c/" + id + "?view=payment", "secondary"));
      estimate.append(a(linkText, "/c/" + id + "?view=payment", "primary"));
    }
    if (hasPayment) updatePayment(step);
  }
  update();
}


(async () => {
  try {
    profile = await api("/api/profile");
    document.querySelector("#brand").textContent = profile.name;
    document.querySelector("#mode").textContent = profile.mode === "mock" ? "Симулятор ЮKassa" : "Тестовый MCP ЮKassa";
    await openPage(location.href, { push: false, focus: false });
  } catch (error) { notify(error); }
})();

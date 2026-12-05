"use strict";

const app = document.querySelector("#app");
let profile;
const fmt = new Intl.NumberFormat("ru-RU", { style: "currency", currency: "RUB",
  minimumFractionDigits: 0, maximumFractionDigits: 2 });
const rub = kopecks => fmt.format(kopecks / 100);
const statuses = {
  OPEN: "Диалог", DRAFT: "Смета на подтверждении", PENDING: "Ожидает оплаты",
  PAID: "Оплачен", CANCELED: "Платёж отменён", REVIEW: "Проверка мастерской",
  PAYMENT_CREATION_UNKNOWN: "Результат создания уточняется"
};
const successText = "Разъём меняйте. Батарею оставьте как есть. Тысячу за диагностику я уже платил.";
const stopText = "Давайте заменим разъём, если весь ремонт уложится в 3 000 ₽.";

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}
function button(text, fn, className = "") {
  const control = el("button", { textContent: text, type: "button", className });
  control.onclick = async () => {
    control.disabled = true;
    try { await fn(); } catch (error) { notify(error); } finally { control.disabled = false; }
  };
  return control;
}
const a = (text, href) => el("a", { textContent: text, href });

async function api(path, body) {
  const response = await fetch(path, body === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}
function notify(error) {
  const region = app.querySelector("[role=alert]") || app.appendChild(el("p", { className: "error", role: "alert" }));
  region.textContent = error.message;
}
function intro(title, text) {
  return el("section", { className: "intro" }, el("p", { className: "mode",
    textContent: (profile.mode === "mock" ? "Симулятор ЮKassa" : "Тестовый MCP ЮKassa") +
      (profile.ai ? " · Router AI" : " · Демодиалог") }), el("h1", { textContent: title }),
    el("p", { className: "summary", textContent: text }));
}

async function landing() {
  app.append(intro("Приёмная мастерской", profile.subtitle));
  if (profile.mode !== "mock") {
    app.append(el("section", { className: "card" }, "Откройте ссылку на вашу заявку, выданную мастерской."));
    return;
  }
  const card = el("section", { className: "card landing" }, el("h2", { textContent: "Демо ремонта ноутбука" }),
    el("p", { textContent: "Уточните диагноз и выберите работу. Мастерская получит наряд после проверки оплаты." }),
    button("Открыть демо-чат", async () => {
      const result = await api("/api/c", { ...profile.demo, rules: profile.rules });
      location.assign("/c/" + result.id);
    }));
  app.append(card);
}
function input(label, name, value = "", multiline = false) {
  const control = el(multiline ? "textarea" : "input", { name, value });
  return el("label", {}, label, control);
}
function row(container, item = {}) {
  const fragment = document.querySelector("#row").content.cloneNode(true);
  fragment.querySelector("[name=name]").value = item.name || "";
  fragment.querySelector("[name=keyword]").value = item.keyword || "";
  fragment.querySelector("[name=price]").value = item.cents ? item.cents / 100 : "";
  const fields = fragment.querySelector(".fields");
  fragment.querySelector("button").onclick = () => { if (container.children.length > 1) fields.remove(); };
  container.append(fragment);
}
async function workshop() {
  app.append(intro("Панель мастерской", "Подготовьте диагностику и дайте клиенту ссылку на чат."));
  const demo = profile.mode === "mock" ? profile.demo : {};
  const rows = el("div", { className: "rows" });
  (demo.items || [{}]).forEach(item => row(rows, item));
  const form = el("form", { className: "card" }, el("h2", { textContent: "Новая заявка" }),
    input("Устройство", "device", demo.device), input("Диагноз мастера", "diagnosis", demo.diagnosis, true),
    input("Правила мастерской", "rules", profile.rules, true), el("h3", { textContent: "Смета" }), rows,
    button("Добавить работу", () => { if (rows.children.length < 8) row(rows); }, "secondary"),
    input("Оплаченная диагностика, ₽", "deposit", demo.deposit ? demo.deposit / 100 : ""),
    ...(profile.mode === "live" ? [input("ID платежа за диагностику", "deposit_id")] : []),
    el("button", { type: "submit", textContent: "Создать заявку" }));
  const outcome = el("p", { role: "status" });
  form.append(outcome);
  const list = el("div");
  async function refresh() {
    const cases = await api("/api/workshop");
    const paid = cases.filter(item => item.order);
    list.replaceChildren(el("h2", { textContent: "Оплаченные наряды" }),
      ...paid.map(item => el("article", { className: "ticket" },
        el("strong", { textContent: item.order.number + " · " + item.device }),
        el("p", { textContent: item.confirmed.items.map(work => work.name).join(", ") }),
        el("p", { textContent: "Доплата " + rub(item.confirmed.due) + " · " +
          (item.mode === "mock" ? "симуляция" : "ЮKassa") }))),
      ...(!paid.length ? [el("p", { textContent: "Оплаченных нарядов пока нет." })] : []),
      el("h2", { textContent: "Все заявки" }),
      ...cases.map(item => el("article", { className: "ticket" },
        a(item.device + " · " + item.id.slice(0, 8), "/c/" + item.id),
        el("p", { textContent: statuses[item.state] + " · create_payment: " + item.create_calls +
          (item.mode === "mock" ? " (симуляция)" : " (MCP)") }),
        ...(item.state === "PAYMENT_CREATION_UNKNOWN" && item.attempt ?
          [el("small", { textContent: item.attempt.description })] : []))));
  }
  form.onsubmit = async event => {
    event.preventDefault();
    const submit = form.querySelector("[type=submit]");
    submit.disabled = true;
    try {
      const data = Object.fromEntries(new FormData(form));
      const items = [...rows.children].map(line => ({
        name: line.querySelector("[name=name]").value,
        keyword: line.querySelector("[name=keyword]").value,
        cents: Math.round(Number(line.querySelector("[name=price]").value) * 100)
      }));
      const result = await api("/api/c", { ...data, items, deposit: Math.round(Number(data.deposit) * 100) });
      outcome.replaceChildren(a("Открыть чат клиента", "/c/" + result.id));
      await refresh();
    } catch (error) { notify(error); } finally { submit.disabled = false; }
  };
  app.append(el("div", { className: "grid" }, form,
    el("section", { className: "card" }, button("Обновить заявки", refresh, "secondary"), list)));
  await refresh();
}
function totals(label, value, primary = false) {
  return el("div", { className: primary ? "total due" : "total" }, el("span", { textContent: label }),
    el("strong", { textContent: value }));
}
async function client(id) {
  const path = "/api/c/" + id;
  let state = await api(path);
  const headings = intro(state.device, "Заявка " + id.slice(0, 8));
  headings.querySelector(".mode").textContent =
    (state.mode === "mock" ? "Симулятор ЮKassa" : "Тестовый MCP ЮKassa") +
    (profile.ai ? " · Router AI" : " · Демодиалог");
  const timeline = el("div", { className: "timeline", role: "log" });
  const composer = el("div");
  const details = el("aside", { className: "card details" });
  app.append(headings, el("div", { className: "grid" },
    el("section", { className: "card chat" }, el("h2", { textContent: "Чат приёмной" }), timeline, composer),
    details), el("p", { className: "error", role: "alert" }));
  async function act(action, data = {}) {
    app.querySelector("[role=alert]").textContent = "";
    try {
      state = await api(path + "/" + action, data);
    } catch (error) {
      state = await api(path);
      render();
      throw error;
    }
    render();
  }
  function render() {
    timeline.replaceChildren(...state.messages.map(msg =>
      el("article", { className: "bubble " + msg.role },
        el("small", { textContent: msg.role === "agent" ? "Приёмщик" : "Вы" }),
        el("p", { textContent: msg.text }))));
    timeline.scrollTop = timeline.scrollHeight;
    composer.replaceChildren();
    if (["OPEN", "DRAFT"].includes(state.state)) {
      const text = el("textarea", { placeholder: "Напишите вопрос или выберите работу", required: true,
        maxLength: 1000, rows: 2, ariaLabel: "Сообщение приёмщику" });
      const send = el("button", { textContent: "Отправить", type: "submit" });
      const form = el("form", { className: "composer" }, text, send);
      form.onsubmit = async event => {
        event.preventDefault();
        send.disabled = true;
        try { await act("message", { text: text.value }); }
        catch (error) { notify(error); } finally { send.disabled = false; }
      };
      if (state.mode === "mock") {
        composer.append(el("div", { className: "suggestions" },
          ...[["Что показала диагностика?", "Что показала диагностика?"],
            ["Выбрать разъём", successText], ["Условное согласие", stopText]].map(([label, sample]) =>
            button(label, () => { text.value = sample; text.focus(); }, "secondary"))));
      }
      composer.append(form);
    }
    const estimate = state.confirmed || state.draft;
    details.replaceChildren(el("h2", { textContent: "Смета и оплата" }),
      el("p", { className: "status", textContent: statuses[state.state] }));
    const chosen = new Set(estimate?.items.map(item => item.id) || []);
    for (const item of state.items) {
      const quoted = estimate?.evidence[item.id];
      details.append(el("div", { className: "work" }, totals(item.name, rub(item.cents)),
        ...(estimate ? [el("small", { textContent: chosen.has(item.id) ? "В заказе · «" + quoted + "»" : "Отложено" })] : [])));
    }
    if (estimate) details.append(
      totals("Выбранные работы", rub(estimate.total)),
      totals("Зачёт диагностики", rub(estimate.credit)),
      totals("Доплата", rub(estimate.due), true));
    if (state.state === "DRAFT") {
      const contact = el("input", { placeholder: "Email или телефон", maxLength: 150 });
      if (profile.receipt && state.mode === "live") details.append(el("label", {}, "Контакт для чека", contact));
      details.append(button("Подтвердить: " + estimate.items.map(item => item.name).join(", ") + " · " +
        rub(estimate.due), () => act("confirm", { draft_id: estimate.id, contact: contact.value })));
    }
    if (state.state === "PENDING") {
      if (state.mode === "mock" && !state.mock_paid) {
        details.append(button("Симулировать оплату", () => act("simulate"), "secondary"));
      } else if (state.mode === "live" && state.payment?.url) {
        details.append(el("a", { href: state.payment.url, textContent: "Открыть оплату ЮKassa",
          target: "_blank", rel: "noopener noreferrer", className: "paylink" }));
      }
      details.append(button("Проверить оплату", () => act("check")));
    }
    if (state.state === "PAID") {
      details.append(el("p", { className: "paid", textContent: "Наряд " + state.order.number + " передан в мастерскую." }));
    }
    if (["PAYMENT_CREATION_UNKNOWN", "REVIEW", "CANCELED"].includes(state.state)) {
      details.append(el("p", { textContent: "Мастерская проверит состояние платежа." }),
        button("Обновить статус", async () => { state = await api(path); render(); }, "secondary"));
    }
  }
  render();
}

(async () => {
  try {
    profile = await api("/api/profile");
    document.querySelector("#brand").textContent = profile.name;
    document.title = profile.name + " · Приёмная";
    app.replaceChildren();
    if (location.pathname === "/workshop") await workshop();
    else if (location.pathname.startsWith("/c/")) await client(location.pathname.split("/")[2]);
    else await landing();
  } catch (error) { notify(error); }
})();

/* ============================================================
   AVORERXM: терминал и связь с сервером.
   Дизайн и поведение терминала взяты с визитки avorerx.ru.
   ============================================================ */
(() => {
  const $ = id => document.getElementById(id);
  const screen = $("screen"), out = $("out"), form = $("form"), input = $("cmd"), promptEl = $("prompt");
  const windowEl = $("window");
  const before = $("before"), at = $("at"), after = $("after");
  const finePointer = window.matchMedia("(pointer: fine)").matches;
  const THEMES = ["green", "amber", "white", "synth"];
  const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set(k, v) { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch (e) {} }
  };

  const local = ["localhost", "127.0.0.1"].includes(location.hostname);
  const SERVER = local ? "ws://" + location.host + "/ws" : window.XM.server;

  let me = null;                       // логин вошедшего
  let token = store.get("xm-token");
  let chat = null;                     // открытый чат: { id, type, name, oldest, more, seen }
  let wizard = null;                   // пошаговый ввод (login, passwd, rename)
  let busy = false;

  /* ---------- связь с сервером ---------- */
  let socket = null, ready = false, retry = 0, rid = 0, offline = false, resuming = false;
  const pending = new Map();

  function connect() {
    try { socket = new WebSocket(SERVER); }
    catch (e) { return line("✗ Неверный адрес сервера в js/config.js", "error"); }
    socket.onopen = async () => {
      retry = 0;
      resuming = Boolean(token);
      if (token) await resume();
      resuming = false;
      ready = true;
      if (offline) line("● связь с сервером есть", "ok");
      offline = false;
    };
    socket.onmessage = e => {
      let data;
      try { data = JSON.parse(e.data); } catch (error) { return; }
      if (data.type !== "reply") return event(data);
      const wait = pending.get(data.rid);
      if (!wait) return;
      pending.delete(data.rid);
      clearTimeout(wait.timer);
      if (data.ok) return wait.ok(data);
      wait.fail(Object.assign(new Error(data.error), { code: data.code }));
    };
    socket.onclose = () => {
      if (!offline) line("○ нет связи с сервером, переподключаюсь…", "error"); // пишем один раз, а не на каждой попытке
      offline = true;
      ready = false;
      pending.forEach(w => { clearTimeout(w.timer); w.fail(new Error("Связь прервалась. Проверь, дошло ли действие.")); });
      pending.clear();
      setTimeout(connect, Math.min(15000, 1000 * 2 ** retry++));
    };
  }

  function request(type, data = {}) {
    return new Promise((ok, fail) => {
      const internal = resuming; // во время восстановления сеанса соединение ещё не «ready»
      if (!socket || socket.readyState !== 1 || (!ready && !internal)) return fail(new Error("Нет связи с сервером."));
      const id = ++rid;
      const timer = setTimeout(() => { pending.delete(id); fail(new Error("Сервер не отвечает.")); }, 15000);
      pending.set(id, { ok, fail, timer });
      socket.send(JSON.stringify({ ...data, type, rid: id }));
    });
  }

  async function resume() {
    try {
      const data = await request("resume", { token });
      const fresh = me === null;
      me = data.login;
      if (fresh) enter(true);
      else if (chat) { // дочитываем то, что пришло, пока не было связи
        try { showMissed(await request("open", { chatId: chat.id })); }
        catch (e) { chat = null; line(e.message, "error"); }
      }
      setMode();
    } catch (e) {
      if (e.code === "auth") signedOut(e.message);
      else socket.close(); // сервер не ответил: переподключаемся и пробуем снова
    }
  }

  /* ---------- вывод (всё, что пришло от людей, идёт только как текст) ---------- */
  function el(tag, props = {}, ...kids) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...kids.filter(k => k !== null && k !== undefined));
    return node;
  }
  const toBottom = () => { screen.scrollTop = screen.scrollHeight; };
  const atBottom = () => screen.scrollHeight - screen.scrollTop - screen.clientHeight < 60;
  function print(...nodes) {
    const stick = atBottom();
    out.append(...nodes);
    if (stick) toBottom();
  }
  const line = (text, cls) => print(el("p", { className: cls || "", textContent: text }));
  const title = text => line("── " + text + " ──", "title");
  const kbd = text => el("b", { className: "kbd", textContent: text });
  const table = rows => el("div", { className: "table commands" }, ...rows.map(cells =>
    el("p", {}, ...cells.map(text => el("span", { textContent: text })))));

  const day = time => new Date(time).toLocaleDateString("ru-RU");
  const clock = time => new Date(time).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });

  function messageNode(m) {
    return el("p", { className: "msg" + (m.from === me ? " mine" : "") },
      el("time", { textContent: "[" + clock(m.time) + "]", title: new Date(m.time).toLocaleString("ru-RU") }),
      el("span", {}, el("b", { textContent: (m.from || "удалён") + ": " }), el("span", { className: "text", textContent: m.text })));
  }

  function messageNodes(list) { // с разделителями по дням
    const nodes = [];
    let last = "";
    for (const m of list) {
      if (day(m.time) !== last) { last = day(m.time); nodes.push(el("p", { className: "day", textContent: "—— " + last + " ——" })); }
      nodes.push(messageNode(m));
    }
    return nodes;
  }

  function addMessage(m) {
    if (!chat || chat.id !== m.chatId || chat.seen.has(m.id)) return;
    chat.seen.add(m.id);
    if (day(m.time) !== chat.lastDay) {
      chat.lastDay = day(m.time);
      print(el("p", { className: "day", textContent: "—— " + chat.lastDay + " ——" }));
    }
    if (!chat.oldest) chat.oldest = m.id;
    print(messageNode(m));
  }

  const chatLabel = c => c.type === "dm" ? "@" + c.name : "#" + c.name;

  function showChat(data) {
    chat = { ...data.chat, more: data.more, oldest: data.messages[0]?.id, seen: new Set(data.messages.map(m => m.id)),
      lastDay: data.messages.length ? day(data.messages.at(-1).time) : "" };
    title(chat.type === "dm" ? "ДИАЛОГ С " + chat.name : "ГРУППА " + chat.name);
    if (chat.more) print(el("p", { className: "dim" }, "Более ранние сообщения: ", kbd("history")));
    if (data.messages.length) print(...messageNodes(data.messages));
    else line("Сообщений пока нет.", "dim");
    print(el("p", { className: "dim" }, "Написать: ", kbd("send <текст>"), " · закрыть: ", kbd("close")));
    setMode();
    toBottom();
  }

  function showMissed(data) {
    Object.assign(chat, data.chat);
    const missed = data.messages.filter(m => !chat.seen.has(m.id));
    if (missed.length === data.messages.length && data.more) return showChat(data); // пропустили слишком много
    missed.forEach(addMessage);
  }

  /* ---------- события от сервера ---------- */
  function event(data) {
    if (!me) return;
    if (data.type === "message") {
      if (chat && chat.id === data.chat.id) return addMessage(data.message);
      if (data.message.from === me) return;
      const command = data.chat.type === "dm" ? "chat " + data.chat.name : "group open " + data.chat.name;
      print(el("p", { className: "notice" }, "✉ " + clock(data.message.time) + " новое сообщение: " +
        (data.chat.type === "dm" ? "от " + data.chat.name : data.message.from + " в #" + data.chat.name) + " → ", kbd(command)));
    } else if (data.type === "invited") {
      print(el("p", { className: "notice" }, "+ " + data.by + " пригласил тебя в группу → ", kbd("group open " + data.chat.name)));
    } else if (data.type === "group_event") {
      line("#" + data.chat + ": " + data.text, "dim");
    } else if (data.type === "left") {
      if (chat && chat.id === data.chatId) { chat = null; setMode(); }
      line("Ты вышел из группы " + data.chat, "dim");
    } else if (data.type === "renamed") {
      if (data.from === me) { me = data.to; line("Твой логин изменён: " + me, "notice"); }
      else line(data.from + " теперь " + data.to, "dim");
      if (chat && chat.type === "dm" && chat.name === data.from) chat.name = data.to;
      setMode();
    } else if (data.type === "kicked") signedOut("Сеанс завершён: пароль изменён или доступ отозван.");
  }

  /* ---------- вход и выход ---------- */
  async function login(name, password) {
    const data = await request("login", { login: name, password });
    token = data.token;
    store.set("xm-token", token);
    me = data.login;
    enter(false);
  }

  async function login(name, password) {
    const data = await request("login", { login: name, password });
    token = data.token;
    store.set("xm-token", token);
    me = data.login;
    await services(["Проверка логина и пароля", "Открыт защищённый сеанс", "Запущена служба messages.service"]);
    if (me) enter(false);
  }

  // запуск служб по строчке, как на визитке
  async function services(list) {
    const box = el("div", { className: "services" });
    print(box);
    for (const name of list) {
      const mark = el("span", { className: "dim", textContent: "[ .... ]" });
      box.append(el("p", {}, mark, el("span", { textContent: name })));
      toBottom();
      await new Promise(done => setTimeout(done, calm ? 0 : 110 + Math.random() * 170));
      mark.className = "ok";
      mark.textContent = "[  OK  ]";
    }
  }

  function greet() {
    intro();
    print(el("p", { className: "hello" }, "Добро пожаловать! Набери ", kbd("login"), " для входа или ", kbd("help"), "."));
    if (!finePointer) line("Чтобы открыть клавиатуру, коснись экрана.", "dim");
  }

  function enter(restored) {
    wizard = null;
    chat = null;
    if (restored) intro(); // при обычном входе история терминала остаётся
    line("✓ " + (restored ? "сеанс восстановлен: " : "вход выполнен: ") + me, "ok");
    print(el("p", { className: "hello" }, "Набери ", kbd("help"), " (или «помощь») и нажми Enter."));
    setMode();
    toBottom();
  }

  function forget() { // стираем всё, что мог увидеть следующий за этим компьютером
    // в другой вкладке мог войти кто-то ещё: чужой сеанс не трогаем
    if (store.get("xm-token") === token) store.set("xm-token", null);
    me = null; token = null; chat = null; wizard = null;
    history.length = 0; cursor = 0;
    out.replaceChildren();
    setValue("");
    endCycle();
    setMode();
  }

  function signedOut(reason) {
    forget();
    greet();
    if (reason) line(reason, "error");
  }

  /* ---------- пошаговый ввод: пароли не видны и не попадают в историю ---------- */
  function ask(steps, done) {
    wizard = { steps, done, answers: [] };
    line("Отмена: cancel или Ctrl+C", "dim");
    setMode();
  }

  async function answer(value) {
    const step = wizard.steps[wizard.answers.length];
    line(step.label + " " + (step.secret ? "••••••" : value), "echo");
    if (["cancel", "отмена"].includes(value.trim().toLowerCase())) { wizard = null; setMode(); return line("Отменено."); }
    wizard.answers.push(step.secret ? value : value.trim());
    if (wizard.answers.length < wizard.steps.length) return setMode();
    const { done, answers } = wizard;
    wizard = null;
    setMode();
    await guard(() => done(...answers));
  }

  /* ---------- команды ---------- */
  const need = (arg, usage) => { if (!arg) throw new Error("Использование: " + usage); return arg; };
  const noChat = () => new Error("Нет открытого диалога. Сначала chat <login> или group open <name>.");
  const needGroup = () => { if (!chat || chat.type !== "group") throw new Error("Сначала открой группу: group open <name>."); };
  const people = list => el("div", { className: "table commands" }, ...list.map(u =>
    el("p", {}, el("span", { textContent: u.login }), el("span", { className: u.online ? "ok" : "dim", textContent: u.online ? "● в сети" : "○ не в сети" }))));

  async function listUsers(query) {
    const { users } = await request("users", { query });
    if (!users.length) return line(query ? "Никого не найдено." : "Других пользователей пока нет.", "dim");
    print(people(users));
    print(el("p", { className: "dim" }, "Открыть диалог: ", kbd("chat <login>")));
  }

  const GROUP = {
    async create(name) {
      showChat(await request("createGroup", { name: need(name, "group create <name>") }));
      line("✓ группа создана", "ok");
    },
    async invite(login) {
      needGroup();
      const data = await request("invite", { chatId: chat.id, login: need(login, "group invite <login>") });
      line("✓ " + data.login + " приглашён в группу", "ok");
    },
    async open(name) { showChat(await request("openGroup", { name: need(name, "group open <name>") })); },
    async members() {
      needGroup();
      const data = await request("members", { chatId: chat.id });
      title("УЧАСТНИКИ " + data.name);
      print(people(data.members));
    },
    async leave() {
      needGroup();
      const data = await request("leave", { chatId: chat.id });
      chat = null;
      setMode();
      line("✓ ты покинул группу " + data.name + (data.deleted ? " (она опустела и удалена)" : ""), "ok");
    }
  };

  // guest: работает без входа
  const COMMANDS = [
    { name: "help", usage: "help", ru: "список команд", alias: ["помощь", "команды", "?"], guest: true, run: help },
    { name: "login", usage: "login", ru: "войти в аккаунт", alias: ["вход", "войти"], guest: true, run(arg) {
      if (me) throw new Error("Ты уже вошёл как " + me + ". Сначала logout.");
      if (arg) ask([{ label: "пароль:", secret: true }], password => login(arg, password));
      else ask([{ label: "логин:" }, { label: "пароль:", secret: true }], login);
      keepFullscreen = true;
    } },
    { name: "logout", usage: "logout", ru: "выйти из аккаунта", alias: ["выход", "выйти"], async run() {
      let warning = "";
      try { await request("logout"); }
      catch (e) { warning = "Вышли только на этом устройстве: сервер недоступен."; }
      await services(["Остановлена служба messages.service", "Сеанс закрыт"]);
      signedOut(warning);
    } },
    { name: "whoami", usage: "whoami", ru: "кто я", alias: ["ктоя", "я"], async run() {
      const d = await request("whoami");
      print(table([["логин", d.login], ["аккаунт создан", day(d.createdAt)], ["групп", String(d.groups)]]));
    } },
    { name: "users", usage: "users", ru: "список пользователей", alias: ["пользователи", "люди"], run: () => listUsers("") },
    { name: "find", usage: "find <login>", ru: "поиск по логину", alias: ["найти", "поиск"], run: arg => listUsers(need(arg, "find <login>")) },
    { name: "chat", usage: "chat <login>", ru: "личный диалог", alias: ["чат", "диалог"], async run(arg) {
      showChat(await request("openDm", { login: need(arg, "chat <login>") }));
    } },
    { name: "groups", usage: "groups", ru: "мои группы", alias: ["группы"], async run() {
      const { groups } = await request("groups");
      if (!groups.length) return print(el("p", { className: "dim" }, "Групп пока нет. Создать: ", kbd("group create <name>")));
      print(table(groups.map(g => ["#" + g.name, "участников: " + g.count])));
    } },
    { name: "group", usage: "group create <name>", ru: "создать группу", alias: ["группа"], extra: [
      ["group open <name>", "открыть группу"], ["group invite <login>", "пригласить в открытую группу"],
      ["group members", "участники группы"], ["group leave", "покинуть открытую группу"]], async run(arg) {
      const [, sub = "", rest = ""] = arg.match(/^(\S*)\s*([\s\S]*)$/);
      const words = { создать: "create", пригласить: "invite", открыть: "open", участники: "members", покинуть: "leave" };
      const key = [sub, swap(sub, RU, EN)].map(w => words[w.toLowerCase()] || w.toLowerCase()).find(w => Object.hasOwn(GROUP, w));
      if (!key) throw new Error("group create | open | invite | members | leave");
      await GROUP[key](rest.trim());
    } },
    { name: "send", usage: "send <message>", ru: "отправить сообщение", alias: ["отправить"], async run(arg) {
      if (!chat) throw noChat();
      const data = await request("send", { chatId: chat.id, text: need(arg, "send <message>") });
      addMessage(data.message);
      toBottom();
    } },
    { name: "history", usage: "history", ru: "более ранние сообщения", alias: ["история"], async run() {
      if (!chat) throw noChat();
      if (!chat.more) return line("Это вся переписка.", "dim");
      const data = await request("history", { chatId: chat.id, before: chat.oldest });
      chat.more = data.more;
      chat.oldest = data.messages[0]?.id;
      data.messages.forEach(m => chat.seen.add(m.id));
      title("РАНЕЕ В " + chatLabel(chat));
      print(...messageNodes(data.messages));
      if (chat.more) print(el("p", { className: "dim" }, "Ещё раньше: ", kbd("history")));
      line("── конец фрагмента ──", "title");
      toBottom();
    } },
    { name: "close", usage: "close", ru: "закрыть диалог", alias: ["закрыть"], run() {
      if (!chat) throw noChat();
      line("Закрыт " + chatLabel(chat), "dim");
      chat = null;
      setMode();
    } },
    { name: "rename", usage: "rename", ru: "сменить логин", alias: ["логин"], run() {
      ask([{ label: "новый логин:" }, { label: "текущий пароль:", secret: true }], async (login, password) => {
        me = (await request("rename", { login, password })).login;
        setMode();
        line("✓ новый логин: " + me, "ok");
      });
    } },
    { name: "passwd", usage: "passwd", ru: "сменить пароль", alias: ["пароль"], run() {
      ask([{ label: "текущий пароль:", secret: true }, { label: "новый пароль:", secret: true }, { label: "ещё раз:", secret: true }], async (password, next, again) => {
        if (next !== again) throw new Error("Новые пароли не совпадают.");
        await request("passwd", { password, next });
        line("✓ пароль изменён, на других устройствах выполнен выход", "ok");
      });
    } },
    { name: "music", usage: "music [on|off]", ru: "музыка", alias: ["музыка"], guest: true, run(arg) {
      const music = window.SynthMusic;
      if (!music.set) throw new Error("Этот браузер не умеет играть такую музыку.");
      const want = /^(on|вкл)/i.test(arg) ? true : /^(off|stop|выкл|стоп)/i.test(arg) ? false : !music.isOn();
      music.set(want);
      print(want ? el("p", {}, "♫ играет synthwave… выключить: ", kbd("music off")) : el("p", { textContent: "музыка выключена" }));
    } },
    { name: "theme", usage: "theme [name]", ru: "цвет терминала", alias: ["тема", "цвет"], guest: true, run(arg) {
      const current = document.documentElement.dataset.theme || "green";
      const next = THEMES.includes(arg) ? arg : THEMES[(THEMES.indexOf(current) + 1) % THEMES.length];
      setTheme(next);
      line("тема: " + next + " · доступные: " + THEMES.join(", "));
    } },
    { name: "fullscreen", usage: "fullscreen [on|off]", ru: "полный экран", alias: ["full", "экран"], guest: true, pc: true, run(arg) {
      const active = Boolean(document.fullscreenElement);
      const want = /^(on|вкл)/i.test(arg) ? true : /^(off|выкл)/i.test(arg) ? false : !active;
      keepFullscreen = want;
      if (want === active) return line(active ? "полный экран уже включён" : "полный экран уже выключен");
      if (want) { enterFullscreen(); line("включаю полный экран… выйти: Esc"); }
      else { document.exitFullscreen().catch(() => {}); line("выхожу из полного экрана"); }
    } },
    { name: "clear", usage: "clear", ru: "очистить терминал", alias: ["cls", "очистить"], guest: true, run() {
      out.replaceChildren();
      if (chat) line("Открыт " + chatLabel(chat), "dim");
    } },
    { name: "exit", usage: "exit", ru: "завершить сессию", alias: ["конец"], guest: true, async run() {
      if (me) await request("logout").catch(() => {}); // без связи просто забываем сеанс здесь
      forget();
      keepFullscreen = false;
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      window.SynthMusic.set?.(false);
      await services(["Остановлена служба messages.service", "Очищен буфер экрана", "Сессия завершена"]);
      line("Вкладку можно закрыть. Новая сессия: login", "dim");
    } }
  ];

  // на телефонах и там, где браузер не умеет полный экран, команды fullscreen нет
  const canFullscreen = finePointer && Boolean(document.fullscreenEnabled);
  if (!canFullscreen) COMMANDS.splice(COMMANDS.findIndex(c => c.pc), 1);

  function help() {
    line("Доступные команды:");
    const list = COMMANDS.filter(c => me ? c.name !== "login" : c.guest);
    print(table(list.flatMap(c => [[c.usage, c.ru], ...(c.extra || [])])));
    if (finePointer) line("Tab — дописать, ↑ ↓ — история, Ctrl+L — очистить.", "dim");
  }

  /* ---------- разбор ввода ---------- */
  // если забыли переключить раскладку: «рудз» → help. Текст после команды не меняется.
  const EN = "qwertyuiop[]asdfghjkl;'zxcvbnm,.";
  const RU = "йцукенгшщзхъфывапролджэячсмитьбю";
  const swap = (s, from, to) => [...s].map(ch => { const i = from.indexOf(ch.toLowerCase()); return i < 0 ? ch : to[i]; }).join("");

  function parse(text) {
    const [, head, arg = ""] = text.trim().match(/^(\S+)(?:\s+([\s\S]*))?$/);
    const word = head.toLowerCase().replace(/^\/+/, "");
    for (const v of [word, swap(word, RU, EN), swap(word, EN, RU)]) {
      const command = COMMANDS.find(c => c.name === v || c.alias.includes(v));
      if (command) return { command, arg };
    }
    return null;
  }

  async function guard(action) {
    busy = true;
    form.classList.add("busy");
    try { await action(); }
    catch (error) {
      if (error.code === "auth" && me) signedOut(error.message);
      else {
        if (error.code === "no_chat") { chat = null; setMode(); }
        line("✗ " + error.message, "error");
      }
    }
    busy = false;
    form.classList.remove("busy");
    toBottom();
    if (finePointer) input.focus({ preventScroll: true });
  }

  async function execute(text) {
    print(el("p", { className: "echo" }, el("span", { textContent: promptEl.textContent }), " " + text));
    toBottom();
    const found = parse(text);
    if (!(found && ["fullscreen", "exit"].includes(found.command.name))) restoreFullscreen();
    if (!found) {
      line("xm: " + text.split(/\s/)[0] + ": команда не найдена", "error");
      return print(el("p", {}, "Набери ", kbd("help"), ", чтобы увидеть список команд."));
    }
    if (!me && !found.command.guest) return line("✗ " + found.command.name + ": сначала войди (login).", "error");
    const restore = text;
    await guard(async () => {
      try { await found.command.run(found.arg.trim()); }
      catch (error) {
        if (found.command.name === "send" && found.arg) setValue(restore); // не теряем набранное
        throw error;
      }
    });
  }

  /* ---------- строка ввода с блочным курсором ---------- */
  const secret = () => Boolean(wizard && wizard.steps[wizard.answers.length].secret);

  function paint() {
    const v = secret() ? "•".repeat(input.value.length) : input.value;
    const pos = document.activeElement === input ? (input.selectionStart ?? v.length) : v.length;
    before.textContent = v.slice(0, pos);
    at.textContent = v.charAt(pos) || " ";
    after.textContent = v.slice(pos + 1);
    form.classList.toggle("focus", document.activeElement === input);
  }
  ["input", "keyup", "click", "focus", "blur"].forEach(n => input.addEventListener(n, paint));
  document.addEventListener("selectionchange", paint);
  input.addEventListener("input", toBottom);

  function setValue(v) {
    input.value = v;
    input.setSelectionRange(v.length, v.length);
    paint();
  }

  function setMode() {
    promptEl.textContent = wizard ? wizard.steps[wizard.answers.length].label :
      (me || "гость") + "@xm:" + (chat ? chatLabel(chat) : "~") + "$";
    input.type = secret() ? "password" : "text";
    input.autocomplete = secret() ? "new-password" : "off";
    paint();
  }

  const history = [];
  let cursor = 0;

  form.addEventListener("submit", e => {
    e.preventDefault();
    if (busy) return;
    const text = input.value;
    setValue("");
    if (wizard) return answer(text);
    if (!text.trim()) { print(el("p", { className: "echo" }, el("span", { textContent: promptEl.textContent }))); return toBottom(); }
    history.push(text.trim());
    cursor = history.length;
    execute(text.trim());
  });

  screen.addEventListener("click", e => {
    if (!e.target.closest("a, input") && !String(getSelection())) input.focus({ preventScroll: true });
  });

  /* ---------- Tab: дописать и перелистывать ---------- */
  let cycle = null;
  const suggest = el("p", { className: "suggest", hidden: true });
  form.after(suggest);
  function endCycle() { cycle = null; suggest.hidden = true; }

  function complete(e) {
    if (wizard) return;
    if (cycle && input.value === cycle.list[cycle.index]) {
      cycle.index = (cycle.index + (e.shiftKey ? -1 : 1) + cycle.list.length) % cycle.list.length;
    } else {
      if (e.shiftKey) return;
      const typed = input.value.toLowerCase().replace(/^\s+/, "");
      const all = /[а-я]/.test(typed) ? COMMANDS.flatMap(c => c.alias) :
        [...COMMANDS.filter(c => c.name !== "group").map(c => c.name), "group create", "group open", "group invite", "group members", "group leave"];
      const list = all.filter(w => w.startsWith(typed));
      if (!list.length) { if (input.value) e.preventDefault(); return endCycle(); }
      cycle = { list, index: 0 };
    }
    e.preventDefault();
    setValue(cycle.list[cycle.index]);
    suggest.replaceChildren(...cycle.list.map((word, i) => el("span", { textContent: word, className: i === cycle.index ? "current" : "" })));
    suggest.hidden = cycle.list.length < 2;
    if (!suggest.hidden) toBottom();
  }

  input.addEventListener("input", endCycle);
  input.addEventListener("keydown", e => {
    if (!["Tab", "Shift"].includes(e.key)) endCycle();
    if (e.ctrlKey && e.code === "KeyC" && input.selectionStart === input.selectionEnd) {
      e.preventDefault();
      if (busy) return;
      line("^C", "dim");
      wizard = null;
      setValue("");
      setMode();
    } else if (e.ctrlKey && e.code === "KeyL") {
      e.preventDefault();
      out.replaceChildren();
    } else if (!wizard && !busy && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      cursor = Math.max(0, Math.min(history.length, cursor + (e.key === "ArrowUp" ? -1 : 1)));
      setValue(history[cursor] || "");
    } else if (e.key === "Tab" && !e.ctrlKey && !e.altKey) complete(e);
  });

  // печатать можно сразу, даже если курсор не в строке
  document.addEventListener("keydown", e => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key.length === 1 && e.key !== " " && !e.target.closest("input, a")) input.focus();
  });

  // клавиатура телефона не должна закрывать строку ввода
  if (window.visualViewport) {
    visualViewport.addEventListener("resize", () => {
      if (visualViewport.scale > 1.01) return;
      windowEl.style.height = visualViewport.height + "px";
      window.scrollTo(0, 0);
      if (document.activeElement === input) toBottom();
    });
  }

  function setTheme(name) {
    document.documentElement.dataset.theme = name;
    store.set("theme", name);
    document.querySelector('meta[name="theme-color"]').content = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();
  }

  /* ---------- полный экран на ПК (как на визитке) ----------
     Сразу при открытии браузер этого не разрешает, поэтому включаем
     с первым нажатием клавиши или кликом. Вышел по Esc — вернётся со следующей
     командой. Выключил командой fullscreen off — не навязываем. */
  let keepFullscreen = true;
  function isFullscreen() {
    return Boolean(document.fullscreenElement) || window.matchMedia("(display-mode: fullscreen)").matches;
  }
  function enterFullscreen() {
    const request = document.documentElement.requestFullscreen();
    if (request) request.catch(() => {});
  }
  function restoreFullscreen() {
    if (canFullscreen && keepFullscreen && !isFullscreen()) enterFullscreen();
  }
  if (canFullscreen) {
    const events = ["keydown", "click"];
    const first = e => {
      if (e.type === "keydown") {
        if (e.ctrlKey || e.metaKey || e.altKey || !(e.key.length === 1 || e.key === "Enter")) return;
      } else if (e.target.closest("a")) return;
      if (keepFullscreen && !isFullscreen()) enterFullscreen();
    };
    const stop = () => {
      if (!document.fullscreenElement) return;
      events.forEach(n => document.removeEventListener(n, first, true));
      document.removeEventListener("fullscreenchange", stop);
    };
    document.addEventListener("fullscreenchange", stop);
    events.forEach(n => document.addEventListener(n, first, true));
  }

  /* ---------- крупная надпись: XM всегда красные ---------- */
  function banner() {
    const glyphs = {
      A: [" ███ ", "█   █", "█████", "█   █", "█   █"],
      V: ["█   █", "█   █", "█   █", " █ █ ", "  █  "],
      O: [" ███ ", "█   █", "█   █", "█   █", " ███ "],
      R: ["████ ", "█   █", "████ ", "█  █ ", "█   █"],
      E: ["█████", "█    ", "████ ", "█    ", "█████"],
      X: ["█   █", " █ █ ", "  █  ", " █ █ ", "█   █"],
      M: ["█   █", "██ ██", "█ █ █", "█   █", "█   █"]
    };
    const row = (word, i) => [...word].map(c => glyphs[c][i]).join(" ");
    const pre = el("pre", { className: "banner" });
    for (let i = 0; i < 5; i++) {
      pre.append(row("AVORER", i) + " ", el("span", { className: "banner-x", textContent: row("XM", i) }), i < 4 ? "\n" : "");
    }
    pre.setAttribute("aria-label", "AVORERXM");
    pre.setAttribute("role", "img");
    return pre;
  }

  function intro() {
    out.replaceChildren(banner());
    line("AVORERXM :: мессенджер в терминале", "sub");
    line("Сеанс открыт: " + new Date().toLocaleString("ru-RU"), "dim");
  }

  /* ---------- запуск ---------- */
  setTheme(THEMES.includes(store.get("theme")) ? store.get("theme") : "green");
  greet();
  if (token) line("Восстанавливаю сеанс…", "dim");
  setMode();
  if (finePointer) input.focus({ preventScroll: true });
  connect();
})();

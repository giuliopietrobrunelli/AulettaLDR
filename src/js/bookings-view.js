import {
  getPrenotazioniByDateRange,
  getPrenotazioniUtente,
  getAllTurni,
  confermaPresenza,
  createPrenotazione,
  annullaPrenotazione,
  cediPrenotazione,
  getAllUtentiRegistrati,
  getRichiesteInArrivo,
  accettaRichiestaCessione,
  rifiutaRichiestaCessione,
  getLimiteSettimanale,
  getLimiteGiornaliero,
  getSettimaneAnticipo,
} from "./db.js";
import { getProfilePicUrl } from "./profile-utils.js";
import { showToast } from "./toast.js";
import { confirmAction } from "./confirm.js";
import { supabase, sessionReady } from "./supabase-client.js";
import { calendarRender } from "./calendar-render.js";
import { modal } from "./modal.js";
import { profiloUtente, setProfiloUtente } from "./user-state.js"

// array dei nomi dei mesi
const MONTHS = [
  "Gennaio",
  "Febbraio",
  "Marzo",
  "Aprile",
  "Maggio",
  "Giugno",
  "Luglio",
  "Agosto",
  "Settembre",
  "Ottobre",
  "Novembre",
  "Dicembre",
];
const MONTHS_SHORT = [
  "gen",
  "feb",
  "mar",
  "apr",
  "mag",
  "giu",
  "lug",
  "ago",
  "set",
  "ott",
  "nov",
  "dic",
];

// array dei giorni della settimana
const WEEKDAYS_FULL = [
  "domenica",
  "lunedì",
  "martedì",
  "mercoledì",
  "giovedì",
  "venerdì",
  "sabato",
];

// bookings-view.js
export let MAX_WEEKLY_BOOKINGS = null;

export const limiteSettimanaleReady = (async () => {
  const { data, error } = await getLimiteSettimanale();
  if (!error && data != null) {
    MAX_WEEKLY_BOOKINGS = data;
  } else {
    showToast("error", "Errore nel recupero di dati. Riavvia l'app");
  }
})();

// limite giornaliero (turni massimi per utente nello stesso giorno)
export let MAX_DAILY_BOOKINGS = null;

export const limiteGiornalieroReady = (async () => {
  const { data, error } = await getLimiteGiornaliero();
  if (!error && data != null) {
    MAX_DAILY_BOOKINGS = data;
  } else {
    showToast("error", "Errore nel recupero di dati. Riavvia l'app");
  }
})();

// cache dei turni caricati dal db
let turniCache = null;
let turniTuttiCache = null;
// timer per il refresh periodico della vista
let refreshTimer = null;
// canale supabase realtime per le notifiche
let notificheChannel = null;

// formatta una data oggetto js in stringa yyyy-mm-dd
function formatDbDate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

// converte una stringa data del db in oggetto js date
export function parseDbDate(str) {
  const [y, m, d] = str.split("T")[0].split("-").map(Number);
  return new Date(y, m - 1, d);
}

// converte una stringa orario (hh:mm) in minuti totali
function parseTimeMinutes(timeStr) {
  const [h, m] = timeStr.split(":").map(Number);
  return h * 60 + m;
}

// restituisce solo ore e minuti da una stringa orario
function formatClock(timeStr) {
  return timeStr?.slice(0, 5) ?? "";
}

// crea etichetta oraria leggibile per il turno
export function formatTurnLabel(turn) {
  if (!turn) return "";
  // if (turn.indice === 7) return `${formatClock(turn.orario_inizio)} in poi`;
  return `${formatClock(turn.orario_inizio)} - ${formatClock(turn.orario_fine)}`;
}

// ritorna le iniziali+nome utente (es. M.Rossi)
function formatUserShortName(user) {
  if (!user?.nome || !user?.cognome) return "";
  return `${user.nome.charAt(0).toUpperCase()}.${user.cognome}`;
}

// formatta la data del giorno per titoli (es. Martedì 17 Maggio 2024)
export function formatDayTitle(date) {
  const weekday = WEEKDAYS_FULL[date.getDay()];
  const label = weekday.charAt(0).toUpperCase() + weekday.slice(1);
  return `${label} ${date.getDate()} ${MONTHS[date.getMonth()]} ${date.getFullYear()}`;
}

// trova inizio settimana (lunedì) relativa a una data
function getWeekStart(date) {
  const d = new Date(date);
  const weekday = (d.getDay() + 6) % 7;
  d.setDate(d.getDate() - weekday);
  d.setHours(0, 0, 0, 0);
  return d;
}

// carica i turni dal db e memorizza in cache
async function loadTurni() {
  if (turniCache) return turniCache;
  try {
    const turni = await getAllTurni();
    turniCache = turni ?? [];
  } catch (err) {
    console.error('impossibile caricare i turni:', err);
    turniCache = [];
  }
  return turniCache;
}

// determina il turno corrente in base all'orario attuale
function getCurrentTurn(turni, now = new Date()) {
  const minutes = now.getHours() * 60 + now.getMinutes();

  for (const turn of [...turni].sort((a, b) => a.indice - b.indice)) {
    const start = parseTimeMinutes(turn.orario_inizio);
    let end = parseTimeMinutes(turn.orario_fine);
    if (end <= start) end = 24 * 60; // fallback
    if (minutes >= start && minutes < end) return turn;
  }

  return null;
}

async function loadTuttiTurni() {
  if (turniTuttiCache) return turniTuttiCache;
  try {
    const turni = await getAllTurni(false);
    turniTuttiCache = turni ?? [];
  } catch (err) {
    console.error('impossibile caricare tutti i turni:', err);
    turniTuttiCache = [];
  }
  return turniTuttiCache;
}

// determina il turno che copre l'orario attuale, indipendentemente dal fatto
// che sia attivo o meno. restituisce null se nessun turno copre questo orario
async function getCurrentTurnInfo(now = new Date()) {
  const tuttiTurni = await loadTuttiTurni();
  return getCurrentTurn(tuttiTurni, now);
}

// verifica se una prenotazione è futura rispetto a ora
function isUpcomingBooking(prenotazione, turni, now = new Date()) {
  const date = parseDbDate(prenotazione.data_prenotazione);
  const todayDate = new Date(now);
  todayDate.setHours(0, 0, 0, 0);

  if (date > todayDate) return true;
  if (date < todayDate) return false;

  const turn = turni.find((t) => t.id_turno === prenotazione.id_turno);
  if (!turn) return false;

  const current = getCurrentTurn(turni, now);
  if (current?.id_turno === prenotazione.id_turno) return false;

  const minutes = now.getHours() * 60 + now.getMinutes();
  return parseTimeMinutes(turn.orario_inizio) > minutes;
}

// restituisce lo stato leggibile della prenotazione (confermata/non confermata)
function getStatoInfo(prenotazione, isActive) {
  if (prenotazione.data_conferma || prenotazione.stato === "confermata") {
    return { label: "Confermata", className: "confermata" };
  }
  if (prenotazione.stato === "riservata") {
    return { label: "Riservata", className: "riservata" };
  }
  if (prenotazione.stato === "annullata") {
    return { label: "Annullata", className: "annullata" };
  }
  return { label: "Non confermata", className: "non-confermata" };
}

// conta il numero di prenotazioni dell'utente nella settimana attuale
export function countWeeklyBookings(prenotazioni, referenceDate) {
  const ref = !referenceDate
    ? new Date()
    : referenceDate instanceof Date
      ? referenceDate
      : parseDbDate(referenceDate);

  const weekStart = getWeekStart(ref);
  const weekEnd = new Date(weekStart);
  weekEnd.setDate(weekEnd.getDate() + 6);

  return prenotazioni.filter((p) => {
    const d = parseDbDate(p.data_prenotazione);
    return d >= weekStart && d <= weekEnd;
  }).length;
}

// conta le prenotazioni dell'utente nello stesso giorno di referenceDate
export function countDailyBookings(prenotazioni, referenceDate) {
  const ref = !referenceDate
    ? new Date()
    : referenceDate instanceof Date
      ? referenceDate
      : parseDbDate(referenceDate);

  return prenotazioni.filter((p) => {
    const d = parseDbDate(p.data_prenotazione);
    return (
      d.getFullYear() === ref.getFullYear() &&
      d.getMonth() === ref.getMonth() &&
      d.getDate() === ref.getDate()
    );
  }).length;
}

// aggiorna la scritta con il numero di prenotazioni settimanali
function updateBookingCount(count) {
  const label = `${count}/${MAX_WEEKLY_BOOKINGS}`;
  document.querySelectorAll("[data-booking-count]").forEach((el) => {
    el.textContent = label;
  });
}

// aggiorna lo stato attuale dell'auletta (libera, tua, occupata)
function updateAulettaState(currentBooking, profilo, turnoDisattivato = false) {
  const els = document.querySelectorAll('[data-get-info="auletta-state"]');
  els.forEach((el) => {
    if (turnoDisattivato) {
      el.textContent = "non è disponibile";
      el.className = 'unavailable';
      return;
    }

    if (!currentBooking) {
      el.textContent = 'è libera';
      el.className = 'available';
      return;
    }

    if (currentBooking.id_utente === profilo?.id_utente) {
      el.textContent = 'è occupata da te';
      el.className = 'mine';
    } else {
      el.textContent = "è occupata";
      el.className = "occupied";
    }
  });
}

// genera il badge di stato (confermata/non confermata)
function createStatusBadge(prenotazione, isActive) {
  const { label, className } = getStatoInfo(prenotazione, isActive);
  const badge = document.createElement("span");
  badge.className = `reservation-status ${className}`;
  badge.textContent = label;
  return badge;
}

// genera una riga utente con foto profilo e nome breve
function createUserRow(user) {
  const row = document.createElement("div");
  row.className = "horizontal-container";

  const img = document.createElement("img");
  img.className = "profile-pic";
  img.src = getProfilePicUrl(user);
  img.alt = "";

  const name = document.createElement("span");
  name.textContent = formatUserShortName(user);

  row.append(img, name);
  return row;
}

// genera la card grafica di una prenotazione
function createReservationCard(
  prenotazione,
  { isActive = false, isOwn = false } = {},
) {
  const turn = prenotazione.Turno;
  const card = document.createElement("div");
  card.className = "reservation-card";
  if (isActive) card.classList.add("reservation-card-active");

  const info = document.createElement("div");
  info.className = "reservation-info";

  const turnInfo = document.createElement("div");
  turnInfo.className = "reservation-turn-info";

  const title = document.createElement("h2");
  title.className = "semibold";
  title.textContent = `${turn?.indice ?? "?"}° Turno`;

  const time = document.createElement("span");
  time.textContent = formatTurnLabel(turn);

  turnInfo.append(title, time);

  const meta = document.createElement("div");
  meta.className = "reservation-meta horizontal-container";
  meta.appendChild(createStatusBadge(prenotazione, isActive));

  info.append(turnInfo, meta);

  card.appendChild(info);

  if (isActive) {
    const occupiedby = document.createElement("div");
    occupiedby.className = "horizontal-container action-container";
    const user = isOwn ? profiloUtente : prenotazione.Utente;
    if (user) occupiedby.appendChild(createUserRow(user));
    card.appendChild(occupiedby);
  }

  // azioni disponibili sulla propria prenotazione
  if (isOwn) {
    const actions = document.createElement("div");
    actions.className = "horizontal-container action-container";

    let shouldShowActions = false;

    // bottone conferma presenza (solo se turno attivo e non già confermata)
    if (
      isActive &&
      !prenotazione.data_conferma &&
      prenotazione.stato !== "confermata"
    ) {
      const btnConfirm = document.createElement("button");
      btnConfirm.type = "button";
      btnConfirm.className = "w-text";
      btnConfirm.innerHTML = "<span>Conferma presenza</span>";
      btnConfirm.addEventListener("click", async () => {
        btnConfirm.disabled = true;
        const { error } = await confermaPresenza(prenotazione.id_prenotazione);
        if (error) {
          showToast("error", "Impossibile confermare la presenza", "x");
          btnConfirm.disabled = false;
          return;
        }
        showToast("success", "Presenza confermata", "check");
        await refreshBookingsData();
      });
      actions.appendChild(btnConfirm);
      shouldShowActions = true;
    }

    // bottone modifica — disponibile fino a 30 min dopo l'inizio del turno
    const now = new Date();
    const turnoStart = parseDbDate(prenotazione.data_prenotazione);
    if (prenotazione.Turno?.orario_inizio) {
      const [h, m] = prenotazione.Turno.orario_inizio.split(":").map(Number);
      turnoStart.setHours(h, m, 0, 0);
    }
    const diffMinuti = (now - turnoStart) / 60000; // positivo = turno già iniziato

    if (diffMinuti < 30 && prenotazione.stato !== "confermata") {
      const btnEdit = document.createElement("button");
      btnEdit.type = "button";
      btnEdit.className = "w-text";
      btnEdit.innerHTML = "<span>Modifica</span>";
      btnEdit.addEventListener("click", () => openModificaModal(prenotazione));
      actions.appendChild(btnEdit);
      shouldShowActions = true;
    }

    if (shouldShowActions) {
      card.appendChild(actions);
    }
  }

  return card;
}

// genera una riga che raccoglie prenotazioni di una certa data o sezione
function createBookingsRow(title, cards) {
  const row = document.createElement("div");
  row.className = "bookings-row";

  const indicator = document.createElement("div");
  indicator.className = "bookings-day-indicator";
  indicator.innerHTML = `<span>${title}</span>`;

  row.appendChild(indicator);
  cards.forEach((card) => row.appendChild(card));
  return row;
}

// aggiorna la modal riepilogo settimanale prenotazioni per il mese visualizzato
export async function renderBookingsModal(profilo, viewDate) {
  const modal = document.getElementById("modal-le-mie-prenotazioni");
  if (!modal) return;

  const lista = modal.querySelector(".lista-notifiche");
  if (!lista) return;

  // usa la data passata, oppure il mese del calendario, oppure oggi
  const date = calendarRender.getMonthViewDate?.() ?? new Date();
  const year = date.getFullYear();
  const month = date.getMonth();

  // calcola tutte le settimane che intersecano il mese
  const firstDay = new Date(year, month, 1);
  const lastDay = new Date(year, month + 1, 0);

  const weeks = [];
  let cursor = getWeekStart(firstDay);
  while (cursor <= lastDay) {
    const end = new Date(cursor);
    end.setDate(end.getDate() + 6);
    weeks.push({ start: new Date(cursor), end });
    cursor = new Date(cursor);
    cursor.setDate(cursor.getDate() + 7);
  }

  // carica le prenotazioni dell'utente per tutto il periodo necessario
  const rangeStart = formatDbDate(weeks[0].start);
  const rangeEnd = formatDbDate(weeks[weeks.length - 1].end);
  const { data: prenotazioni } = await getPrenotazioniUtente(
    profilo.id_utente,
    rangeStart,
    rangeEnd,
  );

  lista.replaceChildren();

  const now = new Date();
  now.setHours(0, 0, 0, 0);

  for (const { start, end } of weeks) {
    const startCopy = new Date(start);
    startCopy.setHours(0, 0, 0, 0);
    const endCopy = new Date(end);
    endCopy.setHours(0, 0, 0, 0);

    const count = (prenotazioni ?? []).filter((p) => {
      const d = parseDbDate(p.data_prenotazione);
      return d >= startCopy && d <= endCopy;
    }).length;

    const row = document.createElement("div");
    row.className = "booking-week-row";

    // Se la settimana è già passata, aggiungi la classe "past"
    if (endCopy < now) {
      row.classList.add("past");
    }
    // Se la settimana è quella attuale, aggiungi "current-week"
    if (startCopy <= now && now <= endCopy) {
      row.classList.add("current-week");
    }

    const label = document.createElement("span");
    label.className = "booking-week-label";
    label.textContent = `${start.getDate()} ${MONTHS_SHORT[start.getMonth()]} –  ${end.getDate()} ${MONTHS_SHORT[end.getMonth()]}`;

    const counter = document.createElement("span");
    counter.className = "booking-week-count";
    if (count >= MAX_WEEKLY_BOOKINGS) counter.classList.add("full");
    counter.textContent = `${count}/${MAX_WEEKLY_BOOKINGS}`;

    row.append(label, counter);
    lista.appendChild(row);

    // righe giornaliere indentate: solo i giorni con almeno una prenotazione
    const perGiorno = new Map();
    for (const p of prenotazioni ?? []) {
      const d = parseDbDate(p.data_prenotazione);
      if (d < startCopy || d > endCopy) continue;
      const key = formatDbDate(d);
      const entry = perGiorno.get(key) ?? { date: d, n: 0 };
      entry.n++;
      perGiorno.set(key, entry);
    }

    [...perGiorno.values()]
      .sort((a, b) => a.date - b.date)
      .forEach(({ date: d, n }) => {
        const dRow = document.createElement("div");
        dRow.className = "booking-week-row booking-day-row";
        if (endCopy < now) dRow.classList.add("past");
        if (startCopy <= now && now <= endCopy) dRow.classList.add("current-week");

        const dLabel = document.createElement("span");
        dLabel.className = "booking-week-label";
        dLabel.textContent = `· ${d.getDate()} ${MONTHS_SHORT[d.getMonth()]}`;

        const dCounter = document.createElement("span");
        dCounter.className = "booking-week-count";
        if (n >= MAX_DAILY_BOOKINGS) dCounter.classList.add("full");
        dCounter.textContent = `${n}/${MAX_DAILY_BOOKINGS}`;

        dRow.append(dLabel, dCounter);
        lista.appendChild(dRow);
      });
  }
}

// render delle notifiche di richieste cessione nella modal notifiche
export async function renderNotificheModal() {
  const modal = document.getElementById("modal-notifiche");
  if (!modal) return;

  const lista = modal.querySelector(".lista-notifiche");
  if (!lista) return;

  const { data: richieste, error } = await getRichiesteInArrivo();

  const hasNotifiche = richieste && richieste.length > 0;
  document.querySelectorAll(".notification-dot").forEach((dot) => {
    dot.classList.toggle("hidden", !hasNotifiche);
  });

  lista.replaceChildren();

  if (error || !richieste.length) {
    const empty = document.createElement("span");
    empty.className = "modal-advise";
    empty.innerHTML = `
      <div class="advise-indicator"></div>
      <span class="disabled">Nessuna nuova notifica</span>
    `;
    lista.appendChild(empty);
    return;
  }

  for (const richiesta of richieste) {
    const pren = richiesta.Prenotazione;
    const turn = pren?.Turno;
    const mittente = richiesta.Mittente;

    const data = pren?.data_prenotazione
      ? formatDayTitle(parseDbDate(pren.data_prenotazione))
      : "—";
    const turnoLabel = turn
      ? `${turn.indice}° (${formatTurnLabel(turn)})`
      : "—";
    const nomemittente = mittente ? formatUserShortName(mittente) : "—";

    const advise = document.createElement("span");
    advise.className = "modal-advise take-action";

    advise.innerHTML = `
      <div class="advise-indicator"></div>
      <div class="modal-advise-content">
        <span class="modal-advise-title">Ti cedo il mio turno</span>
        <div class="horizontal-container">
          <span class="disabled">da: </span>
          <span>${nomemittente}</span>
        </div>
        <div class="horizontal-container">
          <span class="disabled">quando: </span>
          <span>${data}</span>
        </div>
        <div class="horizontal-container">
          <span class="disabled">turno: </span>
          <span>${turnoLabel}</span>
        </div>
        <div class="horizontal-container modal-advise-actions">
          <button class="btn-accetta" type="button"><span>Accetta e prenota</span></button>
          <button class="btn-rifiuta" type="button"><span>Rifiuta</span></button>
        </div>
      </div>
    `;

    // handler accetta
    advise
      .querySelector(".btn-accetta")
      .addEventListener("click", async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        const { error } = await accettaRichiestaCessione(
          richiesta.id_richiesta,
        );
        if (error) {
          showToast(
            "error",
            error.message ?? "Impossibile accettare la richiesta",
            "x",
          );
          btn.disabled = false;
          return;
        }
        showToast("success", "Turno accettato!", "check");
        modal.closeAll();
        await refreshBookingsData();
        await renderNotificheModal();
        calendarRender.render();
      });

    // handler rifiuta
    advise
      .querySelector(".btn-rifiuta")
      .addEventListener("click", async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        const { error } = await rifiutaRichiestaCessione(
          richiesta.id_richiesta,
        );
        if (error) {
          showToast("error", "Impossibile rifiutare la richiesta", "x");
          btn.disabled = false;
          return;
        }
        showToast("success", "Richiesta rifiutata", "check");
        modal.closeAll();
        await renderNotificheModal();
      });

    lista.appendChild(advise);
  }
}

// render della vista delle prenotazioni dell'utente
export async function renderBookingsView() {
  const container = document.getElementById("my-bookings");
  if (!container) return;

  const profilo = profiloUtente;
  // se utente non loggato mostro messaggio
  if (!profilo?.id_utente) {
    container.replaceChildren();
    const empty = document.createElement("span");
    empty.className = "bookings-empty disabled";
    empty.textContent = "Accedi per visualizzare le tue prenotazioni.";
    container.appendChild(empty);
    return;
  }

  // carico turni e prenotazioni odierne/mie
  const turni = await loadTurni(true);
  const today = formatDbDate(new Date());
  const weekStart = formatDbDate(getWeekStart(new Date()));

  const [{ data: oggiPrenotazioni }, { data: miePrenotazioni }] =
    await Promise.all([
      getPrenotazioniByDateRange(today, today),
      getPrenotazioniUtente(profilo.id_utente, weekStart),
    ]);

  // prendo eventuale prenotazione corrente
  const currentTurn = getCurrentTurn(turni);
  const currentBooking = currentTurn
    ? (oggiPrenotazioni ?? []).find((p) => p.id_turno === currentTurn.id_turno)
    : null;

  // se non c'è un turno attivo in questo momento, controllo se in realtà
  // esiste un turno ma è stato disattivato — in tal caso l'auletta non è disponibile
  const turnoInfoCompleto = currentTurn ? null : await getCurrentTurnInfo();
  const turnoDisattivato = !currentTurn && turnoInfoCompleto?.attivo === false;

  // aggiorno stato auletta e contatore
  updateAulettaState(currentBooking, profilo, turnoDisattivato);
  updateBookingCount(countWeeklyBookings(miePrenotazioni ?? []));

  // svuoto e preparo i contenitori
  container.replaceChildren();
  const fragments = [];

  // se in questo momento c'è una prenotazione attiva per qualcuno
  if (currentBooking) {
    const isOwn = currentBooking.id_utente === profilo.id_utente;
    const title = isOwn
      ? "Attualmente ti trovi in auletta:"
      : "Attualmente l'auletta è occupata:";

    fragments.push(
      createBookingsRow(title, [
        createReservationCard(currentBooking, { isActive: true, isOwn }),
      ]),
    );
  }

  // tutte le future prenotazioni
  const futureBookings = (miePrenotazioni ?? []).filter((p) => {
    if (
      currentBooking &&
      p.id_prenotazione === currentBooking.id_prenotazione
    ) {
      return false;
    }
    return isUpcomingBooking(p, turni);
  });

  // divisore se esistono sia attuale che future prenotazioni
  if (fragments.length && futureBookings.length) {
    const divider = document.createElement("div");
    divider.className = "divider";
    fragments.push(divider);
  }

  // raggruppo e disegno prenotazioni future per data
  if (futureBookings.length) {
    const byDate = new Map();
    for (const p of futureBookings) {
      const key = p.data_prenotazione.split("T")[0];
      if (!byDate.has(key)) byDate.set(key, []);
      byDate.get(key).push(p);
    }

    for (const [dateKey, prenotazioni] of byDate) {
      prenotazioni.sort(
        (a, b) => (a.Turno?.indice ?? 0) - (b.Turno?.indice ?? 0),
      );
      fragments.push(
        (() => {
          const dateObj = parseDbDate(dateKey);
          const today = new Date();
          today.setHours(0, 0, 0, 0);
          const tomorrow = new Date(today);
          tomorrow.setDate(today.getDate() + 1);
          let prefix = "";

          if (
            dateObj.getFullYear() === today.getFullYear() &&
            dateObj.getMonth() === today.getMonth() &&
            dateObj.getDate() === today.getDate()
          ) {
            prefix = "Oggi, ";
          } else if (
            dateObj.getFullYear() === tomorrow.getFullYear() &&
            dateObj.getMonth() === tomorrow.getMonth() &&
            dateObj.getDate() === tomorrow.getDate()
          ) {
            prefix = "Domani, ";
          }

          return createBookingsRow(
            `${prefix}${formatDayTitle(dateObj)}`,
            prenotazioni.map((p) => createReservationCard(p, { isOwn: true })),
          );
        })(),

      );
    }
  }

  // se non ci sono prenotazioni, mostro messaggio vuoto
  if (!fragments.length) {
    const empty = document.createElement("span");
    empty.className = "bookings-empty disabled";
    empty.textContent = currentBooking
      ? "Nessuna altra prenotazione in programma."
      : "Nessuna prenotazione in programma.";
    container.appendChild(empty);
  } else {
    fragments.forEach((el) => container.appendChild(el));
  }

  await renderBookingsModal(profilo);
}

// ─── modal modifica prenotazione ────────────────────────────────────────────

// cache degli utenti caricati
let utentiCache = null;

// carica l'elenco utenti dal db e salva in cache
export async function loadUtenti() {
  if (utentiCache) return utentiCache;
  const { data, error } = await getAllUtentiRegistrati();
  if (error) {
    console.error("impossibile caricare gli utenti:", error);
    return [];
  }
  utentiCache = data ?? [];
  return utentiCache;
}

// apre il modal per modificare una prenotazione
export async function openModificaModal(prenotazione) {
  const modalEl = document.getElementById("modal-modifica-prenotazione");
  if (!modalEl) {
    return;
  }

  const inputData = document.getElementById("modifica-turno-data");
  const inputTurno = document.getElementById("modifica-turno-orario");
  const selectCedi = document.getElementById("modifica-turno-cedi");
  const btnCedi = document.getElementById("btn-cedi-turno");
  const btnRinuncia = document.getElementById("btn-rinuncia-turno");

  // resetto i bottoni ad ogni apertura modal
  if (btnCedi) {
    btnCedi.disabled = true;
    btnCedi.onclick = null;
  }
  if (btnRinuncia) {
    btnRinuncia.disabled = false;
    btnRinuncia.onclick = null;
  }

  // aggiorno la data visualizzata
  if (inputData) {
    const date = parseDbDate(prenotazione.data_prenotazione);
    inputData.value = formatDayTitle(date);
  }

  // aggiorno il turno visualizzato
  if (inputTurno) {
    const turn = prenotazione.Turno;
    inputTurno.value = turn
      ? `${turn.indice}° Turno — ${formatTurnLabel(turn)}`
      : "";
  }

  // popolo la select degli utenti a cui cedere il turno
  if (selectCedi) {
    selectCedi.innerHTML = '<option value="">Seleziona utente</option>';
    const utenti = await loadUtenti();
    utenti.forEach((u) => {
      const opt = document.createElement("option");
      opt.value = u.id_utente;
      opt.textContent = `${u.cognome} ${u.nome}`;
      selectCedi.appendChild(opt);
    });
    // reset della select e del suo handler
    selectCedi.value = "";
    selectCedi.onchange = () => {
      if (btnCedi) {
        btnCedi.disabled = !selectCedi.value;
        if (selectCedi.value) {
          btnCedi.classList.add("active");
        } else {
          btnCedi.classList.remove("active");
        }
      }
    };
  }

  // assegno handler ai bottoni alla fine per evitare errori
  if (btnCedi) {
    btnCedi.onclick = () =>
      handleCediTurno(prenotazione.id_prenotazione, selectCedi);
  }

  if (btnRinuncia) {
    btnRinuncia.onclick = () =>
      handleRinunciaTurno(prenotazione.id_prenotazione);
  }

  modal.open("modifica-prenotazione");
}

// gestisce la cessione del turno ad altro utente
async function handleCediTurno(id_prenotazione, selectCedi) {
  const id_destinatario = selectCedi?.value;
  if (!id_destinatario) return;

  const nomeDestinatario =
    selectCedi.options[selectCedi.selectedIndex]?.text ?? "questo utente";
  const confirmed = await confirmAction({
    title: "Conferma cessione turno",
    message: `Stai per inviare una richiesta di cessione del turno a ${nomeDestinatario}. La prenotazione resterà a tuo nome fino a quando il destinatario non accetterà la richiesta.`,
    confirmText: "Invia richiesta",
  });
  if (!confirmed) return;

  const btnCedi = document.getElementById("btn-cedi-turno");
  if (btnCedi) {
    btnCedi.disabled = true;
  }

  const { data, error } = await cediPrenotazione(id_prenotazione, id_destinatario);

  if (error) {
    // alert('impossibile cedere il turno. riprova più tardi.');
    showToast("error", error.message, "x");
    if (btnCedi) {
      btnCedi.disabled = false;
    }
    return;
  }

  modal.closeAll();
  showToast("success", "Richiesta inviata", "check");
  utentiCache = null;
  await refreshBookingsData();
  calendarRender.render();
}

// gestisce la rinuncia a una prenotazione
async function handleRinunciaTurno(id_prenotazione) {
  const confirmed = await confirmAction({
    title: "Conferma rinuncia turno",
    message: `Stai per rinunciare alla prenotazione del turno. Verrà reso immediatamente disponibile alla prenotazione per tutti gli altri utenti.`,
    confirmText: "Conferma",
  });
  if (!confirmed) return;

  const btnRinuncia = document.getElementById("btn-rinuncia-turno");
  if (btnRinuncia) btnRinuncia.disabled = true;

  const { error } = await annullaPrenotazione(id_prenotazione);

  if (error) {
    // alert('impossibile rinunciare al turno. riprova più tardi.');
    showToast("error", "Impossibile rinunciare al turno", "x");
    if (btnRinuncia) btnRinuncia.disabled = false;
    return;
  }

  modal.closeAll();
  showToast("success", "Prenotazione cancellata", "check");
  await refreshBookingsData();
  // calendarRender.render();
}

// ────────────────────────────────────────────────────────────────────────────

// sottoscrive ai cambiamenti realtime sulla tabella Notifica per l'utente
// loggato, ricaricando la modal notifiche e il dot appena arriva qualcosa
export function initNotificheRealtime() {
  const profilo = profiloUtente;
  if (!profilo?.id_utente) return;

  if (notificheChannel) {
    supabase.removeChannel(notificheChannel);
    notificheChannel = null;
  }

  notificheChannel = supabase
    .channel(`notifiche-${profilo.id_utente}`)
    .on(
      "postgres_changes",
      {
        event: "INSERT",
        schema: "public",
        table: "Notifica",
        filter: `id_utente=eq.${profilo.id_utente}`,
      },
      async (payload) => {
        await renderNotificheModal();
      },
    )
    .on(
      "postgres_changes",
      {
        event: "DELETE",
        schema: "public",
        table: "Notifica",
        filter: `id_utente=eq.${profilo.id_utente}`,
      },
      () => renderNotificheModal(),
    )
    .subscribe((status) => {
      // console.log('stato canale notifiche:', status);
      if (status === "SUBSCRIBED") {
        renderNotificheModal();
      }
      if (
        status === "CHANNEL_ERROR" ||
        status === "TIMED_OUT" ||
        status === "CLOSED"
      ) {
        // console.warn('canale notifiche disconnesso, ritento tra 3s:', status);
        setTimeout(() => initNotificheRealtime(), 3000);
      }
    });
}

// riprova a creare il canale finché window.ldrProfilo non è disponibile
// (copre il caso in cui initBookingsView parte prima che il profilo sia pronto)
function ensureNotificheRealtime(retriesLeft = 20) {
  if (profiloUtente?.id_utente) {
    initNotificheRealtime();
    return;
  }
  if (retriesLeft <= 0) {
    console.warn(
      "impossibile inizializzare il canale notifiche: profilo mai disponibile",
    );
    return;
  }
  setTimeout(() => ensureNotificheRealtime(retriesLeft - 1), 500);
}

// si aggancia anche ai cambi di stato dell'autenticazione, così il canale
// si (ri)crea in automatico dopo login/refresh token, senza dipendere
// dall'ordine di inizializzazione degli script
supabase.auth.onAuthStateChange((event) => {
  if (event === "SIGNED_IN" || event === "TOKEN_REFRESHED") {
    ensureNotificheRealtime();
  }
  if (event === "SIGNED_OUT" && notificheChannel) {
    supabase.removeChannel(notificheChannel);
    notificheChannel = null;
  }
});

// inizializza la vista prenotazioni e il timer di refresh automatico
export function initBookingsView() {
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = setInterval(async () => {
    await refreshAulettaState();
    await renderNotificheModal();
  }, 60_000);

  sessionReady.then(() => ensureNotificheRealtime());
}

// aggiorna la modal delle prenotazioni usando il profilo corrente
export async function refreshBookingsModal(viewDate) {
  const profilo = profiloUtente;
  if (profilo?.id_utente) await renderBookingsModal(profilo, viewDate);
}

// aggiorna solo lo stato dell'auletta, senza forzare sempre la vista
export async function refreshAulettaState() {
  const profilo = profiloUtente;
  if (!profilo?.id_utente) return;

  const turni = await loadTurni();
  const today = formatDbDate(new Date());
  const { data } = await getPrenotazioniByDateRange(today, today);

  const currentTurn = getCurrentTurn(turni);
  const currentBooking = currentTurn
    ? (data ?? []).find((p) => p.id_turno === currentTurn.id_turno)
    : null;

  const turnoInfoCompleto = currentTurn ? null : await getCurrentTurnInfo();
  const turnoDisattivato = !currentTurn && turnoInfoCompleto?.attivo === false;

  updateAulettaState(currentBooking, profilo, turnoDisattivato);

  // aggiorna la vista delle prenotazioni solo se è visibile
  if (!document.getElementById("my-bookings")?.classList.contains("hidden")) {
    await renderBookingsView();
  }
}

export async function refreshBookingsData() {
  // console.log("turni refreshati");
  turniCache = null;
  turniTuttiCache = null;
  calendarRender.invalidateBookingsCache();

  const profilo = profiloUtente;
  if (!profilo?.id_utente) return;

  const turni = await loadTurni();
  const today = formatDbDate(new Date());
  const weekStart = formatDbDate(getWeekStart(new Date()));

  const [{ data: oggiPrenotazioni }, { data: miePrenotazioni }] =
    await Promise.all([
      getPrenotazioniByDateRange(today, today),
      getPrenotazioniUtente(profilo.id_utente, weekStart),
    ]);

  const currentTurn = getCurrentTurn(turni);
  const currentBooking = currentTurn
    ? (oggiPrenotazioni ?? []).find((p) => p.id_turno === currentTurn.id_turno)
    : null;

  const turnoInfoCompleto = currentTurn ? null : await getCurrentTurnInfo();
  const turnoDisattivato = !currentTurn && turnoInfoCompleto?.attivo === false;

  updateAulettaState(currentBooking, profilo, turnoDisattivato);
  updateBookingCount(countWeeklyBookings(miePrenotazioni ?? []));

  if (!document.getElementById("my-bookings")?.classList.contains("hidden")) {
    await renderBookingsView();
  }

  await renderBookingsModal(profilo);
  await renderNotificheModal();
}

export async function initPrenotaModal() {
  const modalPrenota = document.getElementById("modal-prenota");
  if (!modalPrenota) return;

  const prenotaDataInput = document.getElementById("prenota-data");
  const prenotaTurnoSelect = document.getElementById("prenota-turno");
  const btnConferma = document.getElementById("btn-modal-conferma-prenota");
  const btnAnnulla = modalPrenota.querySelector('[data-modal="close-modal"]');

  // usa loadTurni() già esistente nel file (con cache)
  await loadTurni();

  // data minima = oggi, ed è anche il valore selezionato di default
  const oggiStr = new Date().toISOString().split("T")[0];
  const maxData = await getMaxDataPrenotabile();
  const maxStr = maxData.toISOString().split("T")[0];

  prenotaDataInput.min = oggiStr;
  prenotaDataInput.max = maxStr;
  prenotaDataInput.value = oggiStr;

  // calcola l'ultima data prenotabile, applicando la stessa regola
  // usata dal calendario principale (settimane di anticipo prima di sbloccare il mese successivo)
  async function getMaxDataPrenotabile() {
    const oggi = new Date();
    oggi.setHours(0, 0, 0, 0);

    const { data: settimaneAnticipo } = await getSettimaneAnticipo();
    const weeks = settimaneAnticipo ?? 1; // stesso fallback di calendarRender

    const nextMonthStart = new Date(oggi.getFullYear(), oggi.getMonth() + 1, 1);
    const threshold = new Date(nextMonthStart);
    threshold.setDate(threshold.getDate() - weeks * 7);
    const canViewNextMonth = oggi >= threshold;

    const maxOffset = canViewNextMonth ? 1 : 0;
    const rangeEnd = new Date(oggi.getFullYear(), oggi.getMonth() + maxOffset + 1, 0);
    rangeEnd.setHours(0, 0, 0, 0);
    return rangeEnd;
  }

  // usa AbortController per evitare listener duplicati se initPrenotaModal
  // venisse chiamata più volte
  if (modalPrenota._prenotaAbort) modalPrenota._prenotaAbort.abort();
  const ac = new AbortController();
  modalPrenota._prenotaAbort = ac;
  const signal = ac.signal;

  // ── caricamento turni disponibili per la data selezionata ────────────────
  // estratta in una funzione a sé perché va richiamata sia al cambio data
  // sia all'apertura della modal, per precompilare subito i turni di oggi
  const aggiornaTurniDisponibili = async () => {
    const dataSelezionata = prenotaDataInput.value;
    if (!dataSelezionata) {
      resetTurnoSelect(prenotaTurnoSelect, btnConferma);
      return;
    }

    prenotaTurnoSelect.disabled = true;
    prenotaTurnoSelect.innerHTML =
      '<option value="" disabled selected>Caricamento turni...</option>';

    try {
      const { data: prenotazioni, error } = await getPrenotazioniByDateRange(
        dataSelezionata,
        dataSelezionata,
      );
      if (error) throw error;

      const turniOccupatiIds = new Set(
        (prenotazioni ?? []).map((p) => p.id_turno),
      );
      prenotaTurnoSelect.innerHTML =
        '<option value="" disabled selected>Seleziona un orario</option>';

      const adesso = new Date();
      const minutiOra = adesso.getHours() * 60 + adesso.getMinutes();

      // turniCache è già popolata da loadTurni()
      for (const turno of turniCache) {
        const opt = document.createElement("option");
        opt.value = turno.id_turno;

        const inizio = turno.orario_inizio.slice(0, 5);
        const fine = turno.orario_fine
          ? turno.orario_fine.slice(0, 5)
          : "in poi";
        opt.textContent = `${turno.indice}° : ${inizio} - ${fine}`;

        const isOccupato = turniOccupatiIds.has(turno.id_turno);
        const isPassato =
          dataSelezionata === oggiStr &&
          parseTimeMinutes(turno.orario_inizio) <= minutiOra;

        if (isOccupato) {
          opt.disabled = true;
          opt.textContent += " (Occupato)";
        } else if (isPassato) {
          opt.disabled = true;
          opt.textContent += " (Passato)";
        }

        prenotaTurnoSelect.appendChild(opt);
      }

      prenotaTurnoSelect.disabled = false;
    } catch (err) {
      console.error("Errore disponibilità turni:", err);
      showToast("error", "Impossibile verificare la disponibilità.", "x");
      resetTurnoSelect(prenotaTurnoSelect, btnConferma);
    }

    validatePrenotaForm(prenotaDataInput, prenotaTurnoSelect, btnConferma);
  };

  let dateWatcherInterval = null;
  let lastDateValue = prenotaDataInput.value;

  const startDateWatcher = () => {
    lastDateValue = prenotaDataInput.value;
    dateWatcherInterval = setInterval(() => {
      if (prenotaDataInput.value !== lastDateValue) {
        lastDateValue = prenotaDataInput.value;
        aggiornaTurniDisponibili();
      }
    }, 300);
  };

  const stopDateWatcher = () => {
    clearInterval(dateWatcherInterval);
    dateWatcherInterval = null;
  };

  // ── listener cambio data ──────────────────────────────────────────────────
  prenotaDataInput.addEventListener("change", aggiornaTurniDisponibili, {
    signal,
  });
  // ── listener cambio data (quando l'utente esce dal campo) ───────────────
  prenotaDataInput.addEventListener("blur", aggiornaTurniDisponibili, {
    signal
  });

  // ── listener cambio turno ─────────────────────────────────────────────────
  prenotaTurnoSelect.addEventListener(
    "change",
    () => {
      validatePrenotaForm(prenotaDataInput, prenotaTurnoSelect, btnConferma);
    },
    { signal },
  );

  // ── chiusura modal ────────────────────────────────────────────────────────
  const chiudiModalPrenota = () => {
    document.getElementById("prenota-form")?.reset();
    prenotaDataInput.value = oggiStr;
    resetTurnoSelect(prenotaTurnoSelect, btnConferma);
    modal.closeAll();
  };

  btnAnnulla?.addEventListener("click", chiudiModalPrenota, { signal });

  // ── conferma prenotazione ─────────────────────────────────────────────────
  btnConferma.addEventListener(
    "click",
    async () => {
      if (btnConferma.disabled) return;

      const profilo = profiloUtente;
      const data_prenotazione = prenotaDataInput.value;
      const id_turno = prenotaTurnoSelect.value;

      if (!profilo?.id_utente || !id_turno || !data_prenotazione) {
        showToast("error", "Dati incompleti o utente non autenticato.", "x");
        return;
      }

      btnConferma.disabled = true;
      const testoOriginale = btnConferma.innerHTML;
      btnConferma.textContent = "Salvataggio...";

      try {
        const { error } = await createPrenotazione({
          id_utente: profilo.id_utente,
          id_turno,
          data_prenotazione,
        });
        if (error) throw error;

        showToast("success", "Prenotazione registrata!", "check");
        chiudiModalPrenota();

        await refreshBookingsData(); // già invalida la cache internamente
        // calendarRender.render(); // ridisegna con i dati aggiornati

      } catch (err) { // errore sollevato lato server
        
        // console.error("Errore salvataggio prenotazione:", err);
        btnConferma.innerHTML = testoOriginale;
        validatePrenotaForm(prenotaDataInput, prenotaTurnoSelect, btnConferma);
        // distingue il limite giornaliero da quello settimanale (messaggio del trigger DB)
        showBookingDenied(
          /giornalier/i.test(err?.message ?? "") ? "giornaliero" : "settimanale",
        );
      }
    },
    { signal },
  );

  // ── auto-carica i turni ogni volta che la modal viene aperta ─────────────
  // (initPrenotaModal gira già al caricamento della pagina per agganciare i
  // listener: chiamare subito aggiornaTurniDisponibili() qui causava l'errore
  // "impossibile verificare la disponibilità" appena la pagina si carica,
  // perché l'utente potrebbe non essere ancora autenticato a quel punto.
  // osservando la classe "showing" la chiamata parte solo quando la modal
  // diventa realmente visibile, ogni volta che viene aperta)
  const modalObserver = new MutationObserver(async () => {
    if (modalPrenota.classList.contains("showing")) {
      const maxDataAggiornata = await getMaxDataPrenotabile();
      prenotaDataInput.max = maxDataAggiornata.toISOString().split("T")[0];
      aggiornaTurniDisponibili();
      startDateWatcher();
    }
    else {
      stopDateWatcher();
    }
  });
  modalObserver.observe(modalPrenota, {
    attributes: true,
    attributeFilter: ["class"],
  });
  signal.addEventListener("abort", () => {
    modalObserver.disconnect();
    stopDateWatcher();
  });
}

export function validatePrenotaForm(inputData, selectTurno, btn) {
  if (inputData.value && selectTurno.value) {
    btn.disabled = false;
    btn.classList.add("active");
  } else {
    btn.disabled = true;
    btn.classList.remove("active");
  }
}

export function resetTurnoSelect(select, btn) {
  select.innerHTML =
    '<option value="" disabled selected>Seleziona un orario</option>';
  select.disabled = true;
  btn.disabled = true;
  btn.classList.remove("active");
}

// imposta 
export function setMaxWeeklyBookings(valore) {
  MAX_WEEKLY_BOOKINGS = valore;
}

// aggiorna il limite giornaliero in memoria (usato dalla dashboard dopo il salvataggio)
export function setMaxDailyBookings(valore) {
  MAX_DAILY_BOOKINGS = valore;
}

// apre la modal di prenotazione negata con il titolo adatto al tipo di limite
export function showBookingDenied(tipo = "settimanale") {
  const title = document.getElementById("booking-denied-title");
  if (title) {
    title.textContent =
      tipo === "giornaliero"
        ? "Limite prenotazioni giornaliere raggiunto"
        : "Limite prenotazioni settimanali raggiunto";
  }
  modal.open("booking-denied");
}

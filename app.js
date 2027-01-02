import { db, auth } from "./firebase-config.js";
import {
  doc,
  setDoc,
  onSnapshot
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import {
  signInWithEmailAndPassword,
  sendPasswordResetEmail,
  signOut,
  onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  obterPapelUsuario,
  iniciarPainelUsuarios,
  pararPainelUsuarios
} from "./usuarios.js";

const STORAGE_KEY = "escala_5x2_clt_v5";
const LEGACY_STORAGE_KEY = "escala_5x2_clt_v4";
const DOC_REF = doc(db, "escalas", "semana-atual");
const DIAS = ["Seg", "Ter", "Qua", "Qui", "Sex", "Sáb", "Dom"];
const DIAS_CURTOS = ["D", "S", "T", "Q", "Q", "S", "S"];
const MAX_DIAS_PERIODO = 31;

const REGIME_MINUTOS_DIA = {
  42: 504, // 8h24/dia * 5 = 42h
  40: 480, // 8h00/dia * 5 = 40h
};

let modoSomenteLeitura = false;
let editandoId = null;
let ausenciasTemp = [];
let modoVisao = "semanal"; // "semanal" | "mensal"
let filtroSetor = "TODOS";
let carregadoDaNuvem = false;
let unsubscribeFirestore = null;
let estado = carregarEstadoLocal();

// Proteção contra XSS em textos inseridos via innerHTML/atributos
function escaparHTML(valor) {
  return String(valor ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Proteção contra CSV Injection (fórmulas no Excel/Google Sheets)
function escaparCSV(valor) {
  let texto = String(valor ?? "");
  if (/^[=+\-@\t\r]/.test(texto)) {
    texto = `'${texto}`;
  }
  if (/[;"\n\r]/.test(texto)) {
    texto = `"${texto.replace(/"/g, '""')}"`;
  }
  return texto;
}

function aplicarModoLeituraUI() {
  document.body.classList.toggle("somente-leitura", modoSomenteLeitura);
  const badge = document.getElementById("badgeSomenteLeitura");
  if (badge) badge.hidden = !modoSomenteLeitura;

  document.querySelectorAll("[data-admin-only]").forEach((el) => {
    el.hidden = modoSomenteLeitura;
  });
}

function criarEstadoVazio() {
  const inicio = obterProximaSegunda();
  return {
    dataInicio: inicio,
    mesRef: inicio.slice(0, 7),
    tipoMensal: "mes",
    periodoInicio: inicio,
    periodoFim: somarDias(inicio, 29),
    feriados: [],
    setores: [],
    funcionarios: [],
    proximoId: 1,
  };
}

function limparSessaoVisual() {
  localStorage.removeItem(STORAGE_KEY);
  localStorage.removeItem(LEGACY_STORAGE_KEY);
  editandoId = null;
  ausenciasTemp = [];
  filtroSetor = "TODOS";
  carregadoDaNuvem = false;
  estado = criarEstadoVazio();

  const idsParaLimpar = [
    "listaSetores",
    "listaFeriados",
    "theadEscala",
    "tbodyEscala",
    "painelAlertas",
    "folhaA4",
    "resumoGeral",
    "listaAusenciasModal",
  ];
  idsParaLimpar.forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.innerHTML = "";
  });

  const modalA4 = document.getElementById("modalA4");
  if (modalA4) modalA4.hidden = true;
  const modalEdit = document.getElementById("modalEditarFunc");
  if (modalEdit) modalEdit.hidden = true;
}

function atualizarStatusNuvem(texto, tipo = "") {
  const el = document.getElementById("statusNuvem");
  if (!el) return;
  el.textContent = texto;
  el.className = `cloud-badge ${tipo}`;
}

function obterProximaSegunda() {
  const d = new Date();
  const diff = (d.getDay() === 0 ? 1 : 8 - d.getDay()) % 7;
  d.setDate(d.getDate() + diff);
  return toISO(d);
}

function obterMesAtual() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function toISO(dt) {
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
}

function parseISO(iso) {
  const [a, m, d] = iso.split("-").map(Number);
  return new Date(a, m - 1, d);
}

function somarDias(iso, n) {
  const dt = parseISO(iso);
  dt.setDate(dt.getDate() + n);
  return toISO(dt);
}

function formatarDataBR(iso) {
  if (!iso || !iso.includes("-")) return "";
  const [a, m, d] = iso.split("-");
  return `${d}/${m}/${a}`;
}

function formatarDiaMes(iso) {
  if (!iso || !iso.includes("-")) return "";
  const [, m, d] = iso.split("-");
  return `${d}/${m}`;
}

// --- Múltiplos períodos de afastamento + "-" manual por clique ---
function obterAusenciaNoDia(func, iso) {
  const lista = Array.isArray(func.ausencias) ? func.ausencias : [];
  for (const a of lista) {
    if (a.dataSaida && iso < a.dataSaida) continue;
    if (a.dataRetorno && iso >= a.dataRetorno) continue;
    return a;
  }
  return null;
}

function estaForaManualNoDia(func, iso) {
  return Boolean(func.agenda && func.agenda[iso] === "-");
}

function estaForaNoDia(func, iso) {
  return Boolean(obterAusenciaNoDia(func, iso) || estaForaManualNoDia(func, iso));
}

function formatarItemAusencia(a) {
  const motivo = a.motivo?.trim() || "Fora da escala";
  const inicio = a.dataSaida ? `a partir de ${formatarDataBR(a.dataSaida)}` : "";
  const retorno = a.dataRetorno ? `retorno ${formatarDataBR(a.dataRetorno)}` : "sem retorno previsto";
  const partes = [inicio, retorno].filter(Boolean).join(" • ");
  return `${motivo} (${partes})`;
}

function resumoAusencias(func) {
  const hojeISO = toISO(new Date());
  const lista = Array.isArray(func.ausencias) ? func.ausencias : [];

  // Exibe a observação apenas para períodos sem retorno ou com retorno futuro
  const ativas = lista.filter((a) => !a.dataRetorno || a.dataRetorno > hojeISO);

  if (ativas.length === 0) return "";
  if (ativas.length === 1) return formatarItemAusencia(ativas[0]);
  return `${ativas.length} períodos fora • ${formatarItemAusencia(ativas[0])}...`;
}

function diaSemanaIndex(iso) {
  const g = parseISO(iso).getDay();
  return g === 0 ? 6 : g - 1; // 0=Seg .. 5=Sáb, 6=Dom
}

function obterDiasDaSemana(dataInicioISO) {
  return [0, 1, 2, 3, 4, 5, 6].map((i) => somarDias(dataInicioISO, i));
}

function obterDiasDoMes(mesYYYYMM) {
  const [a, m] = mesYYYYMM.split("-").map(Number);
  const total = new Date(a, m, 0).getDate();
  const lista = [];
  for (let d = 1; d <= total; d++) {
    lista.push(`${a}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`);
  }
  return lista;
}

function obterDiasEntre(inicioISO, fimISO) {
  if (!inicioISO || !fimISO) return obterDiasDoMes(estado.mesRef || obterMesAtual());
  let ini = inicioISO;
  let fim = fimISO;
  if (fim < ini) fim = ini;

  const lista = [];
  let cursor = ini;
  while (cursor <= fim && lista.length < MAX_DIAS_PERIODO) {
    lista.push(cursor);
    cursor = somarDias(cursor, 1);
  }
  return lista;
}

function obterDiasVisaoMensal() {
  if (estado.tipoMensal === "periodo") {
    return obterDiasEntre(estado.periodoInicio, estado.periodoFim);
  }
  return obterDiasDoMes(estado.mesRef);
}

function rotuloPeriodoMensal(listaISO = obterDiasVisaoMensal()) {
  if (estado.tipoMensal === "periodo" && listaISO.length > 0) {
    return `${formatarDataBR(listaISO[0])} a ${formatarDataBR(listaISO[listaISO.length - 1])} (${listaISO.length}d)`;
  }
  const [ano, mes] = (estado.mesRef || obterMesAtual()).split("-");
  return `${mes}/${ano}`;
}

function obterSegundasDaLista(listaISO) {
  return listaISO.filter((iso) => diaSemanaIndex(iso) === 0);
}

// Verifica pendências de folgas (F) para destacar a linha em vermelho na tela
function verificarPendenciaFolgas(func, modo, diasSemana, diasPeriodo) {
  if (modo === "semanal") {
    const ativos = diasSemana.filter((iso) => !estaForaNoDia(func, iso));
    if (ativos.length < 7) return null;
    const folgas = diasSemana.filter((iso) => getStatusDia(func, iso) === "F").length;
    if (folgas < 2) {
      return `Falta ${2 - folgas} folga(s) na semana`;
    }
    return null;
  }

  // Modo mensal / por período — regra da Portaria MTE nº 2.041/2026
  const ativosPeriodo = diasPeriodo.filter((iso) => !estaForaNoDia(func, iso));
  if (ativosPeriodo.length < diasPeriodo.length) return null;

  const primeiroDia = diasPeriodo[0];
  const ultimoDia = diasPeriodo[diasPeriodo.length - 1];
  const segundas = obterSegundasDaLista(diasPeriodo);
  for (const segISO of segundas) {
    const semISO = obterDiasDaSemana(segISO);
    if (semISO[6] > ultimoDia || semISO[0] < primeiroDia) continue;
    if (semISO.some((iso) => estaForaNoDia(func, iso))) continue;
    const fCount = semISO.filter((iso) => getStatusDia(func, iso) === "F").length;
    if (fCount < 2) {
      return `Semana ${formatarDiaMes(segISO)} sem 2 folgas`;
    }
  }

  const minPeriodo = Math.ceil((diasPeriodo.length * 2) / 7);
  const folgasPeriodo = diasPeriodo.filter((iso) => getStatusDia(func, iso) === "F").length;
  if (folgasPeriodo < minPeriodo) {
    const escopo = estado.tipoMensal === "periodo" ? "no período" : "no mês";
    return `Apenas ${folgasPeriodo}/${minPeriodo} folgas ${escopo}`;
  }
  return null;
}

function isFeriado(iso) {
  return Array.isArray(estado.feriados) && estado.feriados.includes(iso);
}

function getStatusDia(func, iso) {
  if (obterAusenciaNoDia(func, iso)) return "-";
  if (diaSemanaIndex(iso) === 6) {
    return estaForaManualNoDia(func, iso) ? "-" : "F";
  }
  if (func.agenda && func.agenda[iso]) return func.agenda[iso];
  if (isFeriado(iso)) return "FE";
  return "T";
}

function setStatusDia(func, iso, status) {
  if (!func.agenda) func.agenda = {};
  if (diaSemanaIndex(iso) === 6) {
    func.agenda[iso] = status === "-" ? "-" : "F";
    return;
  }
  func.agenda[iso] = status;
}

function ordenarSetores(lista) {
  return [...lista].sort((a, b) => a.localeCompare(b, "pt-BR"));
}

function ordenarFuncionarios(lista) {
  return [...lista].sort(
    (a, b) =>
      a.setor.localeCompare(b.setor, "pt-BR") ||
      a.nome.localeCompare(b.nome, "pt-BR")
  );
}

function funcionariosVisiveis() {
  const base = filtroSetor === "TODOS"
    ? estado.funcionarios
    : estado.funcionarios.filter((f) => f.setor === filtroSetor);
  return ordenarFuncionarios(base);
}

function migrarFormatoSeNecessario(dados) {
  const dataInicio = dados.dataInicio || obterProximaSegunda();
  const mesRef = dados.mesRef || dataInicio.slice(0, 7) || obterMesAtual();
  const tipoMensal = dados.tipoMensal === "periodo" ? "periodo" : "mes";
  const periodoInicio = dados.periodoInicio || `${mesRef}-01`;
  const periodoFimPadrao = somarDias(periodoInicio, 29);
  const periodoFimBruto = dados.periodoFim || periodoFimPadrao;
  const listaCheck = obterDiasEntre(periodoInicio, periodoFimBruto);
  const periodoFim = listaCheck[listaCheck.length - 1] || periodoInicio;

  const funcs = Array.isArray(dados.funcionarios) ? dados.funcionarios : [];

  funcs.forEach((f) => {
    if (!f.agenda) f.agenda = {};
    if (typeof f.acordo42Confirmado !== "boolean") f.acordo42Confirmado = false;

    if (!Array.isArray(f.ausencias)) {
      f.ausencias = [];
      if (f.foraEscala) {
        f.ausencias.push({
          id: Date.now() + Math.floor(Math.random() * 1000),
          motivo: typeof f.motivoFora === "string" ? f.motivoFora : "",
          dataSaida: typeof f.dataSaida === "string" ? f.dataSaida : "",
          dataRetorno: typeof f.dataRetorno === "string" ? f.dataRetorno : "",
        });
      }
    }

    if (Array.isArray(f.dias) && Object.keys(f.agenda).length === 0) {
      obterDiasDaSemana(dataInicio).forEach((iso, idx) => {
        f.agenda[iso] = idx === 6 ? "F" : (f.dias[idx] || "T");
      });
    }
  });

  const feriados = Array.isArray(dados.feriados)
    ? [...new Set(dados.feriados.filter((x) => typeof x === "string" && x.includes("-")))].sort()
    : [];

  return {
    dataInicio,
    mesRef,
    tipoMensal,
    periodoInicio,
    periodoFim,
    feriados,
    setores: Array.isArray(dados.setores) ? dados.setores : [],
    funcionarios: funcs,
    proximoId: typeof dados.proximoId === "number" ? dados.proximoId : 1,
  };
}

function carregarEstadoLocal() {
  const salvo = localStorage.getItem(STORAGE_KEY) || localStorage.getItem(LEGACY_STORAGE_KEY);
  if (salvo) {
    try {
      return migrarFormatoSeNecessario(JSON.parse(salvo));
    } catch (_) {}
  }
  const inicio = obterProximaSegunda();
  return migrarFormatoSeNecessario({
    dataInicio: inicio,
    mesRef: inicio.slice(0, 7),
    tipoMensal: "mes",
    periodoInicio: inicio,
    periodoFim: somarDias(inicio, 29),
    feriados: [],
    setores: ["Atendimento", "Técnico"],
    funcionarios: [
      {
        id: 1, nome: "Atendimento 1", setor: "Atendimento", regime: 42,
        acordo42Confirmado: false, ausencias: [],
        entrada: "09:00", intInicio: "12:30", intFim: "13:30", saida: "18:24",
        sabEntrada: "08:00", sabIntInicio: "12:30", sabIntFim: "13:30", sabSaida: "17:24",
        agenda: {}
      },
      {
        id: 2, nome: "Atendimento 2", setor: "Atendimento", regime: 42,
        acordo42Confirmado: false, ausencias: [],
        entrada: "08:00", intInicio: "13:30", intFim: "14:30", saida: "17:24",
        sabEntrada: "08:00", sabIntInicio: "13:30", sabIntFim: "14:30", sabSaida: "17:24",
        agenda: {}
      },
      {
        id: 3, nome: "Técnico 1", setor: "Técnico", regime: 42,
        acordo42Confirmado: false, ausencias: [],
        entrada: "08:00", intInicio: "12:00", intFim: "14:00", saida: "18:24",
        sabEntrada: "08:00", sabIntInicio: "12:00", sabIntFim: "13:00", sabSaida: "17:24",
        agenda: {}
      },
      {
        id: 4, nome: "Técnico 2", setor: "Técnico", regime: 42,
        acordo42Confirmado: false, ausencias: [],
        entrada: "08:00", intInicio: "12:00", intFim: "14:00", saida: "18:24",
        sabEntrada: "08:00", sabIntInicio: "12:00", sabIntFim: "13:00", sabSaida: "17:24",
        agenda: {}
      },
    ],
    proximoId: 5,
  });
}

async function salvarEstado() {
  if (modoSomenteLeitura) {
    atualizarStatusNuvem("Modo somente leitura", "");
    return;
  }
  localStorage.setItem(STORAGE_KEY, JSON.stringify(estado));
  try {
    atualizarStatusNuvem("Salvando na nuvem...");
    await setDoc(DOC_REF, {
      ...estado,
      atualizadoEm: new Date().toISOString(),
      atualizadoPor: auth.currentUser?.email || "",
    });
    atualizarStatusNuvem("Sincronizado com Firebase", "ok");
  } catch (err) {
    console.error("Erro ao salvar no Firebase:", err);
    atualizarStatusNuvem("Offline (salvo localmente)", "erro");
  }
}

function horaParaMin(hhmm) {
  if (!hhmm || !hhmm.includes(":")) return 0;
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

function minParaTexto(min) {
  const sinal = min < 0 ? "-" : "";
  const abs = Math.abs(Math.round(min));
  return `${sinal}${Math.floor(abs / 60)}h${String(abs % 60).padStart(2, "0")}`;
}

function minParaHHMM(min) {
  const norm = ((min % 1440) + 1440) % 1440;
  return `${String(Math.floor(norm / 60)).padStart(2, "0")}:${String(norm % 60).padStart(2, "0")}`;
}

function calcularPeriodo(entrada, intInicio, intFim, saida) {
  const ent = horaParaMin(entrada);
  let iniInt = horaParaMin(intInicio);
  let fimInt = horaParaMin(intFim);
  let sai = horaParaMin(saida);
  if (iniInt < ent) iniInt += 1440;
  if (fimInt < iniInt) fimInt += 1440;
  if (sai < fimInt) sai += 1440;
  return { intervaloMin: fimInt - iniInt, trabalhadoMin: (iniInt - ent) + (sai - fimInt) };
}

function calcularHorasPeriodo(func, listaISO) {
  const sem = calcularPeriodo(func.entrada, func.intInicio, func.intFim, func.saida);
  const sab = calcularPeriodo(func.sabEntrada, func.sabIntInicio, func.sabIntFim, func.sabSaida);
  let totalMin = 0;
  listaISO.forEach((iso) => {
    if (estaForaNoDia(func, iso)) return;
    const idx = diaSemanaIndex(iso);
    if (getStatusDia(func, iso) === "T") {
      if (idx === 5) totalMin += sab.trabalhadoMin;
      else if (idx <= 4) totalMin += sem.trabalhadoMin;
    }
  });
  return { sem, sab, totalMin };
}

function atualizarSaidaSugerida(prefixo, sufixo = "") {
  const regime = Number(document.getElementById(`${prefixo}Regime`).value);
  const ent = horaParaMin(document.getElementById(`${prefixo}${sufixo}Entrada`).value);
  const iniInt = horaParaMin(document.getElementById(`${prefixo}${sufixo}IntInicio`).value);
  const fimInt = horaParaMin(document.getElementById(`${prefixo}${sufixo}IntFim`).value);
  let durInt = fimInt - iniInt;
  if (durInt < 0) durInt += 1440;
  document.getElementById(`${prefixo}${sufixo}Saida`).value = minParaHHMM(ent + REGIME_MINUTOS_DIA[regime] + durInt);
}

// Distribui folgas de Seg–Sáb equilibradas por setor, respeitando feriados e dias fora da escala
function distribuirSemana(segundaISO, deslocamento = 0) {
  const diasSemana = obterDiasDaSemana(segundaISO);
  const feriadosIdx = [0, 1, 2, 3, 4, 5].filter((i) => isFeriado(diasSemana[i]));

  estado.setores.forEach((setor) => {
    const equipe = estado.funcionarios.filter(
      (f) => f.setor === setor && diasSemana.some((iso) => !estaForaNoDia(f, iso))
    );
    const cargaDia = [0, 0, 0, 0, 0, 0];

    equipe.forEach((func, pos) => {
      diasSemana.forEach((iso, idx) => {
        if (estaForaNoDia(func, iso)) return;
        if (idx === 6) setStatusDia(func, iso, "F");
        else if (isFeriado(iso)) setStatusDia(func, iso, "FE");
        else setStatusDia(func, iso, "T");
      });

      const candidatos = [0, 1, 2, 3, 4, 5].filter(
        (d) => !feriadosIdx.includes(d) && !estaForaNoDia(func, diasSemana[d])
      );
      if (candidatos.length === 0) return;

      const base = [5, 0, 4, 1, 3, 2];
      const pref = base.map((d) => (d + deslocamento + pos) % 6);

      candidatos.sort((a, b) => {
        if (cargaDia[a] !== cargaDia[b]) return cargaDia[a] - cargaDia[b];
        return pref.indexOf(a) - pref.indexOf(b);
      });

      const escolhido = candidatos[0];
      setStatusDia(func, diasSemana[escolhido], "F");
      cargaDia[escolhido]++;
    });
  });
}

function acaoDistribuirFolgas() {
  if (modoSomenteLeitura) return;
  if (modoVisao === "mensal") {
    const diasPeriodo = obterDiasVisaoMensal();
    if (diasPeriodo.length > 0) {
      const primeiraData = parseISO(diasPeriodo[0]);
      const offset = primeiraData.getDay() === 0 ? -6 : 1 - primeiraData.getDay();
      primeiraData.setDate(primeiraData.getDate() + offset);

      let cursor = toISO(primeiraData);
      const ultimoISO = diasPeriodo[diasPeriodo.length - 1];
      let semanaIdx = 0;

      while (cursor <= ultimoISO) {
        distribuirSemana(cursor, semanaIdx);
        cursor = somarDias(cursor, 7);
        semanaIdx++;
      }
    }
  } else {
    distribuirSemana(estado.dataInicio, 0);
  }
  salvarEstado();
  renderizar();
}

// Auditor Legal (EC nº 141/2026, Portaria MTE nº 2.041/2026, ADIs 8.041/8.042, CLT e Lei nº 605/1949)
function auditarEscala() {
  const alertas = [];
  const diasSemana = obterDiasDaSemana(estado.dataInicio);
  const diasPeriodo = obterDiasVisaoMensal();
  const listaPeriodo = modoVisao === "mensal" ? diasPeriodo : diasSemana;

  estado.funcionarios.forEach((func) => {
    const diasAtivosNoPeriodo = listaPeriodo.filter((iso) => !estaForaNoDia(func, iso));
    if (diasAtivosNoPeriodo.length === 0) return;

    const foraEmParteDoPeriodo = diasAtivosNoPeriodo.length < listaPeriodo.length;
    const { sem, sab, totalMin } = calcularHorasPeriodo(func, diasSemana);
    const esperadoDia = REGIME_MINUTOS_DIA[func.regime];
    const tetoSemana = func.regime * 60;

    if (modoVisao === "semanal") {
      if (!foraEmParteDoPeriodo) {
        const folgasSem = diasSemana.filter((iso) => getStatusDia(func, iso) === "F").length;
        if (folgasSem < 2) {
          alertas.push({
            tipo: "erro",
            titulo: `${func.nome} (${func.setor}): Apenas ${folgasSem} folga(s) na semana`,
            texto: `Além do domingo fixo, o regime 5x2 exige mais 1 folga rotativa entre segunda e sábado.`,
            baseLegal: "EC nº 141/2026, arts. 1º e 2º (CF/88, art. 7º, XV) • CLT, art. 67",
          });
        } else if (folgasSem > 2) {
          alertas.push({
            tipo: "aviso",
            titulo: `${func.nome} (${func.setor}): ${folgasSem} folgas na semana`,
            texto: `Há mais de 2 folgas semanais marcadas (incluindo o domingo). Confirme se há compensação ou banco de horas.`,
            baseLegal: "CLT, art. 59, §§ 2º e 5º (compensação / banco de horas)",
          });
        }
      }

      if (totalMin > tetoSemana) {
        alertas.push({
          tipo: "erro",
          titulo: `${func.nome} (${func.setor}): Excesso semanal (${minParaTexto(totalMin)} / ${func.regime}h00)`,
          texto: `A semana ultrapassa o limite em ${minParaTexto(totalMin - tetoSemana)}.`,
          baseLegal: "EC nº 141/2026 (CF/88, art. 7º, XIII) • CLT, arts. 58 e 59",
        });
      }
    } else if (!foraEmParteDoPeriodo) {
      const primeiroDia = diasPeriodo[0];
      const ultimoDia = diasPeriodo[diasPeriodo.length - 1];
      const segundas = obterSegundasDaLista(diasPeriodo);
      segundas.forEach((segISO) => {
        const semISO = obterDiasDaSemana(segISO);
        if (semISO[6] > ultimoDia || semISO[0] < primeiroDia) return;
        if (semISO.some((iso) => estaForaNoDia(func, iso))) return;
        const fCount = semISO.filter((iso) => getStatusDia(func, iso) === "F").length;
        if (fCount < 2) {
          alertas.push({
            tipo: "erro",
            titulo: `${func.nome} (${func.setor}): Semana de ${formatarDiaMes(segISO)} com ${fCount} folga(s)`,
            texto: `Aloque mais 1 folga rotativa entre segunda e sábado nessa semana (ou clique em "Gerar Rodízio").`,
            baseLegal: "EC nº 141/2026, arts. 1º e 2º (CF/88, art. 7º, XV) • CLT, art. 67",
          });
        }
      });

      const minPeriodo = Math.ceil((diasPeriodo.length * 2) / 7);
      const maxTipico = Math.ceil((diasPeriodo.length * 2) / 7) + 2;
      const folgasPeriodo = diasPeriodo.filter((iso) => getStatusDia(func, iso) === "F").length;
      const feriadosPeriodo = diasPeriodo.filter((iso) => getStatusDia(func, iso) === "FE").length;
      const escopoTxt = estado.tipoMensal === "periodo" ? "no período" : "no mês";

      if (folgasPeriodo < minPeriodo) {
        alertas.push({
          tipo: "erro",
          titulo: `${func.nome} (${func.setor}): Apenas ${folgasPeriodo} folga(s) ${escopoTxt} (${rotuloPeriodoMensal(diasPeriodo)})`,
          texto: `Para um intervalo de ${diasPeriodo.length} dia(s) na escala 5x2, o mínimo calculado é de ${minPeriodo} folgas (F), sem contar feriados (${feriadosPeriodo} FE).`,
          baseLegal: "Portaria MTE nº 2.041/2026, art. 4º, §§ 3º e 4º • EC nº 141/2026",
        });
      } else if (folgasPeriodo > maxTipico) {
        alertas.push({
          tipo: "aviso",
          titulo: `${func.nome} (${func.setor}): ${folgasPeriodo} folgas ${escopoTxt} (${rotuloPeriodoMensal(diasPeriodo)})`,
          texto: `Acima da faixa esperada para ${diasPeriodo.length} dia(s). Confirme se há compensação, férias ou banco de horas.`,
          baseLegal: "CLT, art. 59, §§ 2º e 5º (compensação / banco de horas)",
        });
      }
    }

    // Feriados por data real nos dias ativos
    diasAtivosNoPeriodo.forEach((iso) => {
      if (diaSemanaIndex(iso) === 6 || !isFeriado(iso)) return;
      const st = getStatusDia(func, iso);
      if (st === "F") {
        alertas.push({
          tipo: "erro",
          titulo: `${func.nome} (${func.setor}): Folga rotativa no feriado (${formatarDiaMes(iso)})`,
          texto: `O feriado geralmente não substitui a folga semanal. Marque ${formatarDiaMes(iso)} como FE e mova a folga (F).`,
          baseLegal: "Lei nº 605/1949, art. 9º (feriado não absorve o DSR)",
        });
      } else if (st === "T") {
        alertas.push({
          tipo: "aviso",
          titulo: `${func.nome} (${func.setor}): Trabalhando no feriado (${formatarDiaMes(iso)})`,
          texto: `Trabalho em feriado geralmente exige pagamento em dobro, folga compensatória ou previsão em acordo/convenção.`,
          baseLegal: "Lei nº 605/1949, art. 9º • Súmula 146 do TST",
        });
      }
    });

    [
      { label: "Seg–Sex", dados: sem },
      { label: "Sábado", dados: sab },
    ].forEach(({ label, dados }) => {
      if (dados.trabalhadoMin > 360) {
        if (dados.intervaloMin < 60) {
          alertas.push({
            tipo: "erro",
            titulo: `${func.nome} (${func.setor}): Intervalo curto no ${label} (${minParaTexto(dados.intervaloMin)})`,
            texto: `Acima de 6h/dia, o intervalo mínimo padrão é de 1h00 (redução só via acordo ou convenção coletiva).`,
            baseLegal: "CLT, art. 71, caput e § 4º • CLT, art. 611-A, III",
          });
        } else if (dados.intervaloMin > 120) {
          alertas.push({
            tipo: "aviso",
            titulo: `${func.nome} (${func.setor}): Intervalo acima de 2h no ${label} (${minParaTexto(dados.intervaloMin)})`,
            texto: `Intervalos acima de 2h00 exigem previsão em acordo escrito ou convenção coletiva.`,
            baseLegal: "CLT, art. 71, caput",
          });
        }
      }

      const diff = dados.trabalhadoMin - esperadoDia;
      if (Math.abs(diff) > 0) {
        alertas.push({
          tipo: diff > 0 ? "erro" : "aviso",
          titulo: `${func.nome} (${func.setor}): Jornada ${label} de ${minParaTexto(dados.trabalhadoMin)} (esperado ${minParaTexto(esperadoDia)})`,
          texto: diff > 0
            ? `Gera ${minParaTexto(diff)} extras por dia. Ajuste entrada, intervalo ou saída.`
            : `Está ${minParaTexto(Math.abs(diff))} abaixo do padrão diário de ${minParaTexto(esperadoDia)}.`,
          baseLegal: "CF/88, art. 7º, XIII • CLT, arts. 58 e 59",
        });
      }
    });

    if (
      !estaForaNoDia(func, diasSemana[4]) &&
      !estaForaNoDia(func, diasSemana[5]) &&
      getStatusDia(func, diasSemana[4]) === "T" &&
      getStatusDia(func, diasSemana[5]) === "T"
    ) {
      const descansoMin = (horaParaMin(func.sabEntrada) + 1440) - horaParaMin(func.saida);
      if (descansoMin < 660) {
        alertas.push({
          tipo: "erro",
          titulo: `${func.nome} (${func.setor}): Interjornada curta Sex→Sáb (${minParaTexto(descansoMin)})`,
          texto: `É obrigatório respeitar o descanso mínimo de 11h00 entre duas jornadas de trabalho.`,
          baseLegal: "CLT, art. 66",
        });
      }
    }

    if (func.regime === 42 && !func.acordo42Confirmado) {
      alertas.push({
        tipo: "aviso",
        titulo: `${func.nome} (${func.setor}): Regime 42h semanais (8h24/dia)`,
        texto: `Confirme se há acordo ou convenção coletiva vigente autorizando os 24 min diários acima do limite padrão de 8h/dia na transição (42h → 40h).`,
        baseLegal: "EC nº 141/2026 (transição) • STF — ADIs 8.041 e 8.042 • CLT, art. 59, § 2º e art. 611-A, I",
        confirmar42Id: func.id,
      });
    }
  });

  // Cobertura por setor em dias úteis (avaliada dia a dia)
  const diasUteis = listaPeriodo.filter((iso) => diaSemanaIndex(iso) !== 6 && !isFeriado(iso));
  estado.setores.forEach((setor) => {
    const diasDescobertos = diasUteis.filter((iso) => {
      const ativosNoDia = estado.funcionarios.filter((f) => f.setor === setor && !estaForaNoDia(f, iso));
      return ativosNoDia.length >= 2 && ativosNoDia.every((f) => getStatusDia(f, iso) === "F");
    });
    if (diasDescobertos.length > 0) {
      alertas.push({
        tipo: "erro",
        titulo: `Setor "${setor}": Equipe inteira de folga em ${diasDescobertos.map(formatarDiaMes).join(", ")}`,
        texto: `O setor ficará descoberto neste(s) dia(s) útil(is). Clique em "${modoVisao === "mensal" ? "Gerar Rodízio" : "Distribuir Folgas (Seg–Sáb)"}".`,
        baseLegal: "Regra operacional interna (continuidade do atendimento)",
      });
    }
  });

  if (alertas.length === 0) {
    alertas.push({
      tipo: "ok",
      titulo: "Escala e horários sem inconsistências!",
      texto: "Domingo fixo mantido, cobertura por setor preservada e jornadas dentro dos parâmetros validados.",
      baseLegal: "EC nº 141/2026 • Portaria MTE nº 2.041/2026 • CLT",
    });
  }

  return alertas;
}

function atualizarControlesVisao() {
  const isMensal = modoVisao === "mensal";
  const isPeriodo = isMensal && estado.tipoMensal === "periodo";

  document.getElementById("btnViewSemanal").classList.toggle("active", !isMensal);
  document.getElementById("btnViewMensal").classList.toggle("active", isMensal);
  document.getElementById("wrapDataInicio").hidden = isMensal;
  document.getElementById("wrapTipoMensal").hidden = !isMensal;
  document.getElementById("wrapMesRef").hidden = !isMensal || isPeriodo;
  document.getElementById("wrapPeriodoIni").hidden = !isPeriodo;
  document.getElementById("wrapPeriodoFim").hidden = !isPeriodo;

  document.getElementById("btnGerar").textContent = isMensal
    ? (isPeriodo ? "Gerar Rodízio do Período" : "Gerar Rodízio Mensal")
    : "Distribuir Folgas (Seg–Sáb)";

  if (!isMensal) {
    document.getElementById("tituloQuadro").textContent =
      `Quadro da Escala 5x2 — Semanal (${formatarDataBR(estado.dataInicio)})`;
  } else if (isPeriodo) {
    document.getElementById("tituloQuadro").textContent =
      `Quadro da Escala 5x2 — Período (${rotuloPeriodoMensal()})`;
  } else {
    document.getElementById("tituloQuadro").textContent =
      `Quadro da Escala 5x2 — Mensal (${rotuloPeriodoMensal()})`;
  }
}

function renderizarCelulaDia(func, iso, isDomingoFixo) {
  const ausencia = obterAusenciaNoDia(func, iso);
  if (ausencia) {
    return `<td class="cell-fora" title="${escaparHTML(formatarItemAusencia(ausencia))} (altere no nome do funcionário)">-</td>`;
  }
  const val = getStatusDia(func, iso);
  if (isDomingoFixo && val !== "-") {
    return `<td class="cell-locked" title="${formatarDataBR(iso)} — Domingo fixo (DSR)">F</td>`;
  }
  const clsStatus = val === "-" ? "status-FORA" : `status-${val}`;
  const hint = modoSomenteLeitura
    ? `${formatarDataBR(iso)} — ${val} (somente leitura)`
    : (val === "-"
      ? `${formatarDataBR(iso)} — Fora da escala (clique para alternar)`
      : `${formatarDataBR(iso)} — Clique para alternar T / F / FE / -`);
  return `<td class="cell-status ${clsStatus}" data-id="${func.id}" data-iso="${iso}" title="${hint}">${val}</td>`;
}

function renderizar() {
  aplicarModoLeituraUI();
  document.getElementById("dataInicio").value = estado.dataInicio || "";
  document.getElementById("tipoMensal").value = estado.tipoMensal || "mes";
  document.getElementById("mesRef").value = estado.mesRef || obterMesAtual();
  document.getElementById("periodoInicio").value = estado.periodoInicio || "";
  document.getElementById("periodoFim").value = estado.periodoFim || "";
  atualizarControlesVisao();

  const setoresOrdenados = ordenarSetores(estado.setores);
  if (filtroSetor !== "TODOS" && !setoresOrdenados.includes(filtroSetor)) {
    filtroSetor = "TODOS";
  }

  // Tags de setores, select de cadastro e filtro
  const listaSetores = document.getElementById("listaSetores");
  listaSetores.innerHTML = "";
  const selectSetor = document.getElementById("funcSetor");
  selectSetor.innerHTML = "";
  const selectFiltro = document.getElementById("filtroSetor");
  selectFiltro.innerHTML = `<option value="TODOS">Todos os setores</option>`;

  setoresOrdenados.forEach((setor) => {
    const qtd = estado.funcionarios.filter((f) => f.setor === setor).length;

    const tag = document.createElement("span");
    tag.className = "tag";
    const label = document.createElement("span");
    label.textContent = `${setor} (${qtd})`;
    tag.append(label);

    if (!modoSomenteLeitura) {
      const btnEdit = document.createElement("button");
      btnEdit.type = "button";
      btnEdit.className = "tag-btn";
      btnEdit.title = `Renomear setor "${setor}"`;
      btnEdit.textContent = "✎";
      btnEdit.dataset.editSetor = setor;

      const btnDel = document.createElement("button");
      btnDel.type = "button";
      btnDel.className = "tag-btn tag-btn-del";
      btnDel.title = `Excluir setor "${setor}"`;
      btnDel.textContent = "×";
      btnDel.dataset.delSetor = setor;

      tag.append(btnEdit, btnDel);
    }

    listaSetores.appendChild(tag);
    selectSetor.add(new Option(setor, setor));
    selectFiltro.add(new Option(setor, setor));
  });
  selectFiltro.value = filtroSetor;

  // Tags de feriados cadastrados
  const listaFeriados = document.getElementById("listaFeriados");
  listaFeriados.innerHTML = "";
  estado.feriados.forEach((iso) => {
    const tag = document.createElement("span");
    tag.className = "tag tag-feriado";
    const lbl = document.createElement("span");
    lbl.textContent = `FE ${formatarDataBR(iso)}`;
    tag.append(lbl);

    if (!modoSomenteLeitura) {
      const btnDel = document.createElement("button");
      btnDel.type = "button";
      btnDel.className = "tag-btn tag-btn-del";
      btnDel.textContent = "×";
      btnDel.title = "Remover feriado";
      btnDel.dataset.delFeriado = iso;
      tag.append(btnDel);
    }

    listaFeriados.appendChild(tag);
  });

  const visiveis = funcionariosVisiveis();
  const thead = document.getElementById("theadEscala");
  const tbody = document.getElementById("tbodyEscala");
  thead.innerHTML = "";
  tbody.innerHTML = "";

  if (modoVisao === "semanal") {
    const diasSemana = obterDiasDaSemana(estado.dataInicio);
    thead.innerHTML = `
      <tr>
        <th>Setor</th>
        <th>Funcionário</th>
        <th>Regime</th>
        <th>Seg–Sex (Ent • Int • Saída)</th>
        <th>Sábado (Ent • Int • Saída)</th>
        <th>Jornada</th>
        ${DIAS.map((d, i) => {
          const iso = diasSemana[i];
          const cls = i === 6 ? "col-dom" : (isFeriado(iso) ? "col-feriado" : "");
          return `<th class="${cls}">${d}${i === 6 ? " (Fixo)" : ""}<br><small>${formatarDiaMes(iso)}</small></th>`;
        }).join("")}
        <th>Horas Sem.</th>
        ${modoSomenteLeitura ? "" : "<th>Ações</th>"}
      </tr>
    `;

    visiveis.forEach((func) => {
      const { sem, sab, totalMin } = calcularHorasPeriodo(func, diasSemana);
      const emEdicao = !modoSomenteLeitura && editandoId === func.id;
      const setorOptions = setoresOrdenados
        .map((s) => `<option value="${escaparHTML(s)}" ${s === func.setor ? "selected" : ""}>${escaparHTML(s)}</option>`)
        .join("");

      const tr = document.createElement("tr");
      if (diasSemana.every((iso) => estaForaNoDia(func, iso))) {
        tr.classList.add("row-fora");
      }
      const erroFolga = verificarPendenciaFolgas(func, "semanal", diasSemana, []);
      if (erroFolga) tr.classList.add("row-alerta-erro");
      const erroHtml = erroFolga ? `<span class="erro-tag">⚠ ${escaparHTML(erroFolga)}</span>` : "";

      const resAus = resumoAusencias(func);
      const foraHtml = resAus ? `<span class="fora-tag">${escaparHTML(resAus)}</span>` : "";
      const nomeEsc = escaparHTML(func.nome);
      const setorEsc = escaparHTML(func.setor);

      const nomeCelula = emEdicao
        ? `<input type="text" class="input-inline" data-edit="nome" value="${nomeEsc}" />`
        : (modoSomenteLeitura
          ? `<span class="nome-link">${nomeEsc}</span>${foraHtml}${erroHtml}`
          : `<button type="button" class="nome-link" data-modal-edit="${func.id}" title="Clique para editar funcionário, horários ou afastamentos">${nomeEsc}</button>${foraHtml}${erroHtml}`);

      const acoesCelula = modoSomenteLeitura ? "" : `
        <td>
          <div class="acoes-cell">
            <button class="btn btn-secondary btn-sm" data-editar="${func.id}">${emEdicao ? "Salvar" : "Editar"}</button>
            <button class="btn btn-danger btn-sm" data-del="${func.id}">Remover</button>
          </div>
        </td>
      `;

      tr.innerHTML = `
        <td class="left">${emEdicao ? `<select class="select-inline" data-edit="setor">${setorOptions}</select>` : setorEsc}</td>
        <td class="left">${nomeCelula}</td>
        <td>${emEdicao ? `<select class="select-inline" data-edit="regime"><option value="42" ${func.regime === 42 ? "selected" : ""}>42h</option><option value="40" ${func.regime === 40 ? "selected" : ""}>40h</option></select>` : `${escaparHTML(func.regime)}h`}</td>
        <td class="horario-cell">${
          emEdicao
            ? `<div class="edit-grid">
                 <input type="time" data-edit="entrada" value="${escaparHTML(func.entrada)}" />
                 <input type="time" data-edit="intInicio" value="${escaparHTML(func.intInicio)}" />
                 <input type="time" data-edit="intFim" value="${escaparHTML(func.intFim)}" />
                 <input type="time" data-edit="saida" value="${escaparHTML(func.saida)}" />
               </div>`
            : `${escaparHTML(func.entrada)}–${escaparHTML(func.saida)}<br><small>Int: ${escaparHTML(func.intInicio)}–${escaparHTML(func.intFim)} (${minParaTexto(sem.intervaloMin)})</small>`
        }</td>
        <td class="horario-cell">${
          emEdicao
            ? `<div class="edit-grid">
                 <input type="time" data-edit="sabEntrada" value="${escaparHTML(func.sabEntrada)}" />
                 <input type="time" data-edit="sabIntInicio" value="${escaparHTML(func.sabIntInicio)}" />
                 <input type="time" data-edit="sabIntFim" value="${escaparHTML(func.sabIntFim)}" />
                 <input type="time" data-edit="sabSaida" value="${escaparHTML(func.sabSaida)}" />
               </div>`
            : `${escaparHTML(func.sabEntrada)}–${escaparHTML(func.sabSaida)}<br><small>Int: ${escaparHTML(func.sabIntInicio)}–${escaparHTML(func.sabIntFim)} (${minParaTexto(sab.intervaloMin)})</small>`
        }</td>
        <td>${minParaTexto(sem.trabalhadoMin)}<br><small>Sáb: ${minParaTexto(sab.trabalhadoMin)}</small></td>
        ${diasSemana.map((iso, idx) => renderizarCelulaDia(func, iso, idx === 6)).join("")}
        <td><strong>${minParaTexto(totalMin)}</strong></td>
        ${acoesCelula}
      `;
      tbody.appendChild(tr);
    });
  } else {
    const diasPeriodo = obterDiasVisaoMensal();
    const labelHoras = estado.tipoMensal === "periodo" ? "Horas Per." : "Horas Mês";

    thead.innerHTML = `
      <tr>
        <th class="col-sticky">Funcionário</th>
        <th>Setor</th>
        <th>Horário (Seg–Sex / Sáb)</th>
        ${diasPeriodo.map((iso) => {
          const dt = parseISO(iso);
          const isDom = dt.getDay() === 0;
          const cls = isDom ? "col-dom" : (isFeriado(iso) ? "col-feriado" : "");
          return `<th class="col-dia-mes ${cls}" title="${formatarDataBR(iso)}">${String(dt.getDate()).padStart(2, "0")}<br>${DIAS_CURTOS[dt.getDay()]}</th>`;
        }).join("")}
        <th>Folgas</th>
        <th>${labelHoras}</th>
      </tr>
    `;

    visiveis.forEach((func) => {
      const { totalMin } = calcularHorasPeriodo(func, diasPeriodo);
      const totalFolgas = diasPeriodo.filter((iso) => !estaForaNoDia(func, iso) && getStatusDia(func, iso) === "F").length;

      const tr = document.createElement("tr");
      if (diasPeriodo.every((iso) => estaForaNoDia(func, iso))) {
        tr.classList.add("row-fora");
      }
      const erroFolga = verificarPendenciaFolgas(func, "mensal", [], diasPeriodo);
      if (erroFolga) tr.classList.add("row-alerta-erro");
      const erroHtml = erroFolga ? `<span class="erro-tag">⚠ ${escaparHTML(erroFolga)}</span>` : "";

      const resAus = resumoAusencias(func);
      const foraHtml = resAus ? `<span class="fora-tag">${escaparHTML(resAus)}</span>` : "";
      const nomeEsc = escaparHTML(func.nome);
      const setorEsc = escaparHTML(func.setor);

      const nomeCelula = modoSomenteLeitura
        ? `<span class="nome-link">${nomeEsc}</span>${foraHtml}${erroHtml}`
        : `<button type="button" class="nome-link" data-modal-edit="${func.id}" title="Clique para editar funcionário, Acordo/CCT ou afastamentos">${nomeEsc}</button>${foraHtml}${erroHtml}`;

      tr.innerHTML = `
        <td class="left col-sticky">${nomeCelula}</td>
        <td class="left">${setorEsc}</td>
        <td class="horario-compacto">
          Seg–Sex: ${escaparHTML(func.entrada)}–${escaparHTML(func.saida)} (${escaparHTML(func.intInicio)}–${escaparHTML(func.intFim)})<br>
          <small>Sáb: ${escaparHTML(func.sabEntrada)}–${escaparHTML(func.sabSaida)} (${escaparHTML(func.sabIntInicio)}–${escaparHTML(func.sabIntFim)})</small>
        </td>
        ${diasPeriodo.map((iso) => renderizarCelulaDia(func, iso, diaSemanaIndex(iso) === 6)).join("")}
        <td class="${erroFolga ? "badge-erro-num" : ""}"><strong>${totalFolgas}</strong></td>
        <td><strong>${minParaTexto(totalMin)}</strong></td>
      `;
      tbody.appendChild(tr);
    });
  }

  document.getElementById("resumoGeral").textContent =
    `${visiveis.length} exibido(s) de ${estado.funcionarios.length} funcionário(s) • ${estado.setores.length} setor(es)`;

  const painelAlertas = document.getElementById("painelAlertas");
  painelAlertas.innerHTML = "";
  auditarEscala().forEach((a) => {
    const div = document.createElement("div");
    div.className = `alerta alerta-${a.tipo}`;
    div.innerHTML = `<strong>${escaparHTML(a.titulo)}</strong>${escaparHTML(a.texto)}`;

    if (a.baseLegal) {
      const ref = document.createElement("div");
      ref.className = "alerta-base";
      ref.textContent = `Base legal: ${a.baseLegal}`;
      div.appendChild(ref);
    }

    if (a.confirmar42Id && !modoSomenteLeitura) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-secondary btn-sm";
      btn.style.marginTop = "0.45rem";
      btn.style.display = "block";
      btn.dataset.confirmar42 = a.confirmar42Id;
      btn.textContent = "Confirmar Acordo/CCT deste funcionário";
      div.appendChild(btn);
    }
    painelAlertas.appendChild(div);
  });
}

// Folha A4 (Paisagem) — limpa, sem coluna/linha de setor, sem Folgas, sem Horas e limitada a 31 dias
function gerarFolhaA4() {
  const folha = document.getElementById("folhaA4");
  const hojeBR = new Date().toLocaleDateString("pt-BR");
  const visiveis = funcionariosVisiveis();
  const setoresNoPrint = ordenarSetores([...new Set(visiveis.map((f) => f.setor))]);

  let tabelaHtml = "";
  let periodoTxt = "";
  let subtituloModo = "Semanal";

  if (modoVisao === "semanal") {
    const diasSemana = obterDiasDaSemana(estado.dataInicio);
    periodoTxt = `${formatarDataBR(diasSemana[0])} a ${formatarDataBR(diasSemana[6])}`;
    const cabDias = DIAS.map((d, i) => {
      const iso = diasSemana[i];
      const cls = i === 6 ? "col-dom" : (isFeriado(iso) ? "col-feriado" : "");
      return `<th class="${cls}">${d}<br><small>${formatarDiaMes(iso)}</small></th>`;
    }).join("");

    const bodyRows = visiveis.length === 0
      ? `<tr><td colspan="11">Nenhum funcionário cadastrado.</td></tr>`
      : visiveis.map((f) => {
          const todoFora = diasSemana.every((iso) => estaForaNoDia(f, iso));
          const nomeEsc = escaparHTML(f.nome);
          const resAus = resumoAusencias(f);
          return `
            <tr${todoFora ? ' class="row-fora"' : ""}>
              <td class="left"><strong>${nomeEsc}</strong>${resAus ? `<br><small style="color:#9a3412;">${escaparHTML(resAus)}</small>` : ""}</td>
              <td>${escaparHTML(f.regime)}h</td>
              <td>${escaparHTML(f.entrada)}–${escaparHTML(f.saida)} (Int: ${escaparHTML(f.intInicio)}–${escaparHTML(f.intFim)})</td>
              <td>${escaparHTML(f.sabEntrada)}–${escaparHTML(f.sabSaida)} (Int: ${escaparHTML(f.sabIntInicio)}–${escaparHTML(f.sabIntFim)})</td>
              ${diasSemana.map((iso, i) => {
                if (estaForaNoDia(f, iso)) return `<td class="cell-fora">-</td>`;
                const val = getStatusDia(f, iso);
                return i === 6 ? `<td class="col-dom">F</td>` : `<td class="status-${val}"><strong>${val}</strong></td>`;
              }).join("")}
            </tr>
          `;
        }).join("");

    tabelaHtml = `
      <table class="a4-table">
        <thead>
          <tr>
            <th>Funcionário</th>
            <th>Regime</th>
            <th>Horário Seg–Sex</th>
            <th>Horário Sábado</th>
            ${cabDias}
          </tr>
        </thead>
        <tbody>${bodyRows}</tbody>
      </table>
    `;
  } else {
    const diasPeriodo = obterDiasVisaoMensal().slice(0, MAX_DIAS_PERIODO);
    subtituloModo = estado.tipoMensal === "periodo" ? "Por Período" : "Mensal";
    periodoTxt = estado.tipoMensal === "periodo"
      ? `${escaparHTML(rotuloPeriodoMensal(diasPeriodo))}`
      : `Mês ${escaparHTML(rotuloPeriodoMensal(diasPeriodo))}`;
    const totalCols = diasPeriodo.length + 2;

    const cabDias = diasPeriodo.map((iso) => {
      const dt = parseISO(iso);
      const isDom = dt.getDay() === 0;
      const cls = isDom ? "col-dom" : (isFeriado(iso) ? "col-feriado" : "");
      return `<th class="${cls}">${String(dt.getDate()).padStart(2, "0")}<br>${DIAS_CURTOS[dt.getDay()]}</th>`;
    }).join("");

    const bodyRows = visiveis.length === 0
      ? `<tr><td colspan="${totalCols}">Nenhum funcionário cadastrado.</td></tr>`
      : visiveis.map((f) => {
          const todoFora = diasPeriodo.every((iso) => estaForaNoDia(f, iso));
          const nomeEsc = escaparHTML(f.nome);
          const resAus = resumoAusencias(f);
          return `
            <tr${todoFora ? ' class="row-fora"' : ""}>
              <td class="left"><strong>${nomeEsc}</strong>${resAus ? `<br><small style="color:#9a3412;">${escaparHTML(resAus)}</small>` : ""}</td>
              <td class="horario-compacto-a4">
                ${escaparHTML(f.entrada)}–${escaparHTML(f.saida)} (${escaparHTML(f.intInicio)}–${escaparHTML(f.intFim)})<br>
                Sáb: ${escaparHTML(f.sabEntrada)}–${escaparHTML(f.sabSaida)} (${escaparHTML(f.sabIntInicio)}–${escaparHTML(f.sabIntFim)})
              </td>
              ${diasPeriodo.map((iso) => {
                if (estaForaNoDia(f, iso)) return `<td class="cell-fora">-</td>`;
                const val = getStatusDia(f, iso);
                return diaSemanaIndex(iso) === 6
                  ? `<td class="col-dom">F</td>`
                  : `<td class="status-${val}"><strong>${val}</strong></td>`;
              }).join("")}
            </tr>
          `;
        }).join("");

    tabelaHtml = `
      <table class="a4-table a4-mensal">
        <thead>
          <tr>
            <th>Funcionário</th>
            <th>Horário (Seg–Sex / Sáb)</th>
            ${cabDias}
          </tr>
        </thead>
        <tbody>${bodyRows}</tbody>
      </table>
    `;
  }

  const subFiltro = filtroSetor === "TODOS"
    ? `${setoresNoPrint.length} setor(es)`
    : `Setor: ${escaparHTML(filtroSetor)}`;

  folha.innerHTML = `
    <div class="a4-header">
      <div>
        <h2>Escala de Trabalho 5x2 — ${subtituloModo} (Domingo Fixo)</h2>
        <p>${subFiltro} • ${visiveis.length} funcionário(s)</p>
      </div>
      <div class="a4-meta">
        <div><strong>Período:</strong> ${periodoTxt}</div>
        <div><strong>Emitido em:</strong> ${hojeBR}</div>
      </div>
    </div>

    <div class="legenda" style="margin-bottom: 0.15rem; font-size: 0.72rem;">
      <span><span class="badge badge-T">T</span> Trabalho</span>
      <span><span class="badge badge-F">F</span> Folga Semanal (DSR)</span>
      <span><span class="badge badge-FE">FE</span> Feriado</span>
      <span><span class="badge badge-FORA">-</span> Fora da escala</span>
    </div>

    ${tabelaHtml}

    <div class="a4-footer">
      <div class="a4-assinatura">Responsável pela Escala / Gestão</div>
      <div class="a4-assinatura">Ciência da Equipe / RH</div>
      <div class="a4-assinatura">Data: ____/____/______</div>
    </div>
  `;
}

// --- Modal de edição rápida (com múltiplos períodos fora da escala) ---
function renderizarAusenciasModal() {
  const wrap = document.getElementById("listaAusenciasModal");
  wrap.innerHTML = "";
  if (ausenciasTemp.length === 0) {
    wrap.innerHTML = `<div class="ausencia-vazia">Nenhum período cadastrado para este funcionário.</div>`;
    return;
  }

  ausenciasTemp.forEach((a, idx) => {
    const item = document.createElement("div");
    item.className = "ausencia-item";

    const span = document.createElement("span");
    span.textContent = formatarItemAusencia(a);

    const btnDel = document.createElement("button");
    btnDel.type = "button";
    btnDel.className = "tag-btn tag-btn-del";
    btnDel.title = "Remover este período";
    btnDel.textContent = "×";
    btnDel.dataset.delAusencia = String(idx);

    item.append(span, btnDel);
    wrap.appendChild(item);
  });
}

function abrirModalEditar(id) {
  if (modoSomenteLeitura) return;
  const func = estado.funcionarios.find((f) => f.id === id);
  if (!func) return;

  const sel = document.getElementById("editFuncSetor");
  sel.innerHTML = "";
  ordenarSetores(estado.setores).forEach((s) => sel.add(new Option(s, s)));

  document.getElementById("editFuncId").value = func.id;
  document.getElementById("editFuncNome").value = func.nome;
  sel.value = func.setor;
  document.getElementById("editFuncRegime").value = String(func.regime);
  document.getElementById("editFuncEntrada").value = func.entrada;
  document.getElementById("editFuncIntInicio").value = func.intInicio;
  document.getElementById("editFuncIntFim").value = func.intFim;
  document.getElementById("editFuncSaida").value = func.saida;
  document.getElementById("editFuncSabEntrada").value = func.sabEntrada;
  document.getElementById("editFuncSabIntInicio").value = func.sabIntInicio;
  document.getElementById("editFuncSabIntFim").value = func.sabIntFim;
  document.getElementById("editFuncSabSaida").value = func.sabSaida;
  document.getElementById("editFuncAcordo42").checked = Boolean(func.acordo42Confirmado);

  document.getElementById("novaAusenciaMotivo").value = "";
  document.getElementById("novaAusenciaSaida").value = "";
  document.getElementById("novaAusenciaRetorno").value = "";

  ausenciasTemp = Array.isArray(func.ausencias)
    ? func.ausencias.map((a) => ({ ...a }))
    : [];
  renderizarAusenciasModal();

  document.getElementById("modalEditarFunc").hidden = false;
}

document.getElementById("btnAddAusencia").addEventListener("click", () => {
  if (modoSomenteLeitura) return;
  const motivo = document.getElementById("novaAusenciaMotivo").value.trim();
  const dataSaida = document.getElementById("novaAusenciaSaida").value;
  const dataRetorno = document.getElementById("novaAusenciaRetorno").value;

  if (dataSaida && dataRetorno && dataRetorno <= dataSaida) {
    alert("A data de retorno deve ser posterior à data de saída.");
    return;
  }

  ausenciasTemp.push({
    id: Date.now() + Math.floor(Math.random() * 1000),
    motivo: motivo || "Fora da escala",
    dataSaida,
    dataRetorno,
  });

  document.getElementById("novaAusenciaMotivo").value = "";
  document.getElementById("novaAusenciaSaida").value = "";
  document.getElementById("novaAusenciaRetorno").value = "";
  renderizarAusenciasModal();
});

document.getElementById("listaAusenciasModal").addEventListener("click", (e) => {
  if (modoSomenteLeitura) return;
  const btn = e.target.closest("button[data-del-ausencia]");
  if (!btn) return;
  const idx = Number(btn.dataset.delAusencia);
  ausenciasTemp.splice(idx, 1);
  renderizarAusenciasModal();
});

document.getElementById("formModalEditar").addEventListener("submit", (e) => {
  e.preventDefault();
  if (modoSomenteLeitura) return;
  const id = Number(document.getElementById("editFuncId").value);
  const func = estado.funcionarios.find((f) => f.id === id);
  if (!func) return;

  const nome = document.getElementById("editFuncNome").value.trim();
  if (nome) func.nome = nome;
  func.setor = document.getElementById("editFuncSetor").value;
  func.regime = Number(document.getElementById("editFuncRegime").value);
  func.entrada = document.getElementById("editFuncEntrada").value;
  func.intInicio = document.getElementById("editFuncIntInicio").value;
  func.intFim = document.getElementById("editFuncIntFim").value;
  func.saida = document.getElementById("editFuncSaida").value;
  func.sabEntrada = document.getElementById("editFuncSabEntrada").value;
  func.sabIntInicio = document.getElementById("editFuncSabIntInicio").value;
  func.sabIntFim = document.getElementById("editFuncSabIntFim").value;
  func.sabSaida = document.getElementById("editFuncSabSaida").value;
  func.acordo42Confirmado = document.getElementById("editFuncAcordo42").checked;

  func.ausencias = ausenciasTemp.map((a) => ({ ...a }));

  document.getElementById("modalEditarFunc").hidden = true;
  salvarEstado();
  renderizar();
});

document.getElementById("btnExcluirModal").addEventListener("click", () => {
  if (modoSomenteLeitura) return;
  const id = Number(document.getElementById("editFuncId").value);
  const func = estado.funcionarios.find((f) => f.id === id);
  if (!func || !confirm(`Remover "${func.nome}" da escala?`)) return;
  estado.funcionarios = estado.funcionarios.filter((f) => f.id !== id);
  document.getElementById("modalEditarFunc").hidden = true;
  salvarEstado();
  renderizar();
});

document.getElementById("btnFecharModalEdit").addEventListener("click", () => {
  document.getElementById("modalEditarFunc").hidden = true;
});

// Alternar Semanal / Mensal
document.getElementById("btnViewSemanal").addEventListener("click", () => {
  modoVisao = "semanal";
  renderizar();
});
document.getElementById("btnViewMensal").addEventListener("click", () => {
  modoVisao = "mensal";
  renderizar();
});

// Filtro por setor
document.getElementById("filtroSetor").addEventListener("change", (e) => {
  filtroSetor = e.target.value;
  renderizar();
});

// Feriados por data real
document.getElementById("btnAddFeriado").addEventListener("click", () => {
  if (modoSomenteLeitura) return;
  const iso = document.getElementById("inputFeriadoData").value;
  if (!iso) return;
  if (!estado.feriados.includes(iso)) {
    estado.feriados.push(iso);
    estado.feriados.sort();
    estado.funcionarios.forEach((f) => {
      if (diaSemanaIndex(iso) !== 6 && !estaForaNoDia(f, iso)) {
        setStatusDia(f, iso, "FE");
      }
    });
    salvarEstado();
    renderizar();
  }
  document.getElementById("inputFeriadoData").value = "";
});

document.getElementById("listaFeriados").addEventListener("click", (e) => {
  if (modoSomenteLeitura) return;
  const btn = e.target.closest("button[data-del-feriado]");
  if (!btn) return;
  const iso = btn.dataset.delFeriado;
  estado.feriados = estado.feriados.filter((d) => d !== iso);
  estado.funcionarios.forEach((f) => {
    if (!estaForaNoDia(f, iso) && getStatusDia(f, iso) === "FE") {
      setStatusDia(f, iso, "T");
    }
  });
  salvarEstado();
  renderizar();
});

// Editar / Excluir Setor
document.getElementById("listaSetores").addEventListener("click", (e) => {
  if (modoSomenteLeitura) return;
  const editBtn = e.target.closest("button[data-edit-setor]");
  if (editBtn) {
    const antigo = editBtn.dataset.editSetor;
    const novo = prompt(`Renomear setor "${antigo}" para:`, antigo);
    if (!novo) return;
    const nomeLimpo = novo.trim();
    if (!nomeLimpo || nomeLimpo === antigo) return;
    if (estado.setores.includes(nomeLimpo)) {
      alert(`Já existe um setor chamado "${nomeLimpo}".`);
      return;
    }
    estado.setores = estado.setores.map((s) => (s === antigo ? nomeLimpo : s));
    estado.funcionarios.forEach((f) => {
      if (f.setor === antigo) f.setor = nomeLimpo;
    });
    if (filtroSetor === antigo) filtroSetor = nomeLimpo;
    salvarEstado();
    renderizar();
    return;
  }

  const delBtn = e.target.closest("button[data-del-setor]");
  if (delBtn) {
    const alvo = delBtn.dataset.delSetor;
    const vinculados = estado.funcionarios.filter((f) => f.setor === alvo);
    if (vinculados.length > 0) {
      if (!confirm(`O setor "${alvo}" possui ${vinculados.length} funcionário(s).\nExcluir o setor E todos os funcionários dele?`)) return;
      estado.funcionarios = estado.funcionarios.filter((f) => f.setor !== alvo);
    } else if (!confirm(`Excluir o setor "${alvo}"?`)) {
      return;
    }
    estado.setores = estado.setores.filter((s) => s !== alvo);
    if (filtroSetor === alvo) filtroSetor = "TODOS";
    salvarEstado();
    renderizar();
  }
});

// Auto-sugestão de saída nos formulários
["setor", "func"].forEach((prefixo) => {
  ["Regime", "Entrada", "IntInicio", "IntFim"].forEach((campo) => {
    document.getElementById(`${prefixo}${campo}`).addEventListener("change", () => {
      atualizarSaidaSugerida(prefixo, "");
    });
  });
  ["Regime", "SabEntrada", "SabIntInicio", "SabIntFim"].forEach((campo) => {
    document.getElementById(`${prefixo}${campo}`).addEventListener("change", () => {
      atualizarSaidaSugerida(prefixo, "Sab");
    });
  });
});

// Adicionar setor em lote
document.getElementById("formSetor").addEventListener("submit", (e) => {
  e.preventDefault();
  if (modoSomenteLeitura) return;
  const nome = document.getElementById("setorNome").value.trim();
  const qtd = Math.max(1, Number(document.getElementById("setorQtd").value));
  const regime = Number(document.getElementById("setorRegime").value);
  if (!nome) return;

  if (!estado.setores.includes(nome)) estado.setores.push(nome);
  const existentes = estado.funcionarios.filter((f) => f.setor === nome).length;
  for (let i = 1; i <= qtd; i++) {
    estado.funcionarios.push({
      id: estado.proximoId++,
      nome: `${nome} ${existentes + i}`,
      setor: nome,
      regime,
      acordo42Confirmado: false,
      ausencias: [],
      entrada: document.getElementById("setorEntrada").value,
      intInicio: document.getElementById("setorIntInicio").value,
      intFim: document.getElementById("setorIntFim").value,
      saida: document.getElementById("setorSaida").value,
      sabEntrada: document.getElementById("setorSabEntrada").value,
      sabIntInicio: document.getElementById("setorSabIntInicio").value,
      sabIntFim: document.getElementById("setorSabIntFim").value,
      sabSaida: document.getElementById("setorSabSaida").value,
      agenda: {},
    });
  }
  document.getElementById("setorNome").value = "";
  acaoDistribuirFolgas();
});

// Adicionar funcionário individual
document.getElementById("formFunc").addEventListener("submit", (e) => {
  e.preventDefault();
  if (modoSomenteLeitura) return;
  const nome = document.getElementById("funcNome").value.trim();
  const setor = document.getElementById("funcSetor").value;
  const regime = Number(document.getElementById("funcRegime").value);
  if (!nome || !setor) return;

  estado.funcionarios.push({
    id: estado.proximoId++,
    nome,
    setor,
    regime,
    acordo42Confirmado: false,
    ausencias: [],
    entrada: document.getElementById("funcEntrada").value,
    intInicio: document.getElementById("funcIntInicio").value,
    intFim: document.getElementById("funcIntFim").value,
    saida: document.getElementById("funcSaida").value,
    sabEntrada: document.getElementById("funcSabEntrada").value,
    sabIntInicio: document.getElementById("funcSabIntInicio").value,
    sabIntFim: document.getElementById("funcSabIntFim").value,
    sabSaida: document.getElementById("funcSabSaida").value,
    agenda: {},
  });
  document.getElementById("funcNome").value = "";
  salvarEstado();
  renderizar();
});

// Cliques na tabela
document.getElementById("tbodyEscala").addEventListener("click", (e) => {
  if (modoSomenteLeitura) return;

  const modalBtn = e.target.closest("button[data-modal-edit]");
  if (modalBtn) {
    abrirModalEditar(Number(modalBtn.dataset.modalEdit));
    return;
  }

  const cell = e.target.closest("td.cell-status");
  if (cell) {
    const id = Number(cell.dataset.id);
    const iso = cell.dataset.iso;
    const func = estado.funcionarios.find((f) => f.id === id);
    if (!func || !iso || obterAusenciaNoDia(func, iso)) return;

    const atual = getStatusDia(func, iso);
    if (diaSemanaIndex(iso) === 6) {
      setStatusDia(func, iso, atual === "-" ? "F" : "-");
    } else {
      const ordem = ["T", "F", "FE", "-"];
      setStatusDia(func, iso, ordem[(ordem.indexOf(atual) + 1) % ordem.length]);
    }
    salvarEstado();
    renderizar();
    return;
  }

  const editBtn = e.target.closest("button[data-editar]");
  if (editBtn) {
    const id = Number(editBtn.dataset.editar);
    if (editandoId === id) {
      const tr = editBtn.closest("tr");
      const func = estado.funcionarios.find((f) => f.id === id);
      if (func) {
        const novoNome = tr.querySelector('input[data-edit="nome"]').value.trim();
        if (novoNome) func.nome = novoNome;
        const regimeAntigo = func.regime;
        func.setor = tr.querySelector('select[data-edit="setor"]').value;
        func.regime = Number(tr.querySelector('select[data-edit="regime"]').value);
        if (regimeAntigo !== 42 && func.regime === 42) func.acordo42Confirmado = false;
        func.entrada = tr.querySelector('input[data-edit="entrada"]').value;
        func.intInicio = tr.querySelector('input[data-edit="intInicio"]').value;
        func.intFim = tr.querySelector('input[data-edit="intFim"]').value;
        func.saida = tr.querySelector('input[data-edit="saida"]').value;
        func.sabEntrada = tr.querySelector('input[data-edit="sabEntrada"]').value;
        func.sabIntInicio = tr.querySelector('input[data-edit="sabIntInicio"]').value;
        func.sabIntFim = tr.querySelector('input[data-edit="sabIntFim"]').value;
        func.sabSaida = tr.querySelector('input[data-edit="sabSaida"]').value;
      }
      editandoId = null;
      salvarEstado();
    } else {
      editandoId = id;
    }
    renderizar();
    return;
  }

  const delBtn = e.target.closest("button[data-del]");
  if (delBtn) {
    const id = Number(delBtn.dataset.del);
    estado.funcionarios = estado.funcionarios.filter((f) => f.id !== id);
    if (editandoId === id) editandoId = null;
    salvarEstado();
    renderizar();
  }
});

// Confirmar Acordo/CCT individualmente no Auditor Legal
document.getElementById("painelAlertas").addEventListener("click", (e) => {
  if (modoSomenteLeitura) return;
  const btn = e.target.closest("button[data-confirmar42]");
  if (!btn) return;
  const func = estado.funcionarios.find((f) => f.id === Number(btn.dataset.confirmar42));
  if (!func) return;
  func.acordo42Confirmado = true;
  salvarEstado();
  renderizar();
});

// Período (semanal, mês fechado ou intervalo até 31 dias)
document.getElementById("dataInicio").addEventListener("change", (e) => {
  if (!e.target.value) return;
  estado.dataInicio = e.target.value;
  estado.mesRef = e.target.value.slice(0, 7);
  if (!modoSomenteLeitura) salvarEstado();
  renderizar();
});

document.getElementById("tipoMensal").addEventListener("change", (e) => {
  estado.tipoMensal = e.target.value === "periodo" ? "periodo" : "mes";
  if (estado.tipoMensal === "periodo" && (!estado.periodoInicio || !estado.periodoFim)) {
    estado.periodoInicio = `${estado.mesRef}-01`;
    estado.periodoFim = somarDias(estado.periodoInicio, 29);
  }
  if (!modoSomenteLeitura) salvarEstado();
  renderizar();
});

document.getElementById("mesRef").addEventListener("change", (e) => {
  if (!e.target.value) return;
  estado.mesRef = e.target.value;
  if (!modoSomenteLeitura) salvarEstado();
  renderizar();
});

function aplicarPeriodoValidado(ini, fim) {
  if (!ini) return;
  let dataFim = fim || ini;
  if (dataFim < ini) dataFim = ini;

  const maxFim = somarDias(ini, MAX_DIAS_PERIODO - 1);
  if (dataFim > maxFim) {
    alert(`O período máximo permitido para caber na impressão A4 é de ${MAX_DIAS_PERIODO} dias. A data final foi ajustada automaticamente.`);
    dataFim = maxFim;
  }

  estado.periodoInicio = ini;
  estado.periodoFim = dataFim;
  if (!modoSomenteLeitura) salvarEstado();
  renderizar();
}

document.getElementById("periodoInicio").addEventListener("change", (e) => {
  aplicarPeriodoValidado(e.target.value, estado.periodoFim);
});

document.getElementById("periodoFim").addEventListener("change", (e) => {
  aplicarPeriodoValidado(estado.periodoInicio, e.target.value);
});

// Ações do topo
document.getElementById("btnGerar").addEventListener("click", acaoDistribuirFolgas);

document.getElementById("btnVisualizarA4").addEventListener("click", () => {
  gerarFolhaA4();
  document.getElementById("modalA4").hidden = false;
});
document.getElementById("btnFecharModalA4").addEventListener("click", () => {
  document.getElementById("modalA4").hidden = true;
});
document.getElementById("btnImprimirAgora").addEventListener("click", () => window.print());

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    document.getElementById("modalA4").hidden = true;
    document.getElementById("modalEditarFunc").hidden = true;
  }
});

// Exportar CSV (com proteção contra CSV Injection)
document.getElementById("btnExportar").addEventListener("click", () => {
  const listaISO = modoVisao === "mensal" ? obterDiasVisaoMensal() : obterDiasDaSemana(estado.dataInicio);
  const header = [
    "Setor", "Funcionario", "Regime", "Ausencias",
    "SegSex_Entrada", "SegSex_IntInicio", "SegSex_IntFim", "SegSex_Saida",
    "Sab_Entrada", "Sab_IntInicio", "Sab_IntFim", "Sab_Saida",
    ...listaISO.map(formatarDiaMes),
    "Horas"
  ].map(escaparCSV).join(";");

  const linhas = funcionariosVisiveis().map((f) => {
    const { totalMin } = calcularHorasPeriodo(f, listaISO);
    const ausTxt = Array.isArray(f.ausencias)
      ? f.ausencias.map(formatarItemAusencia).join(" | ")
      : "";
    return [
      f.setor, f.nome, `${f.regime}h`, ausTxt,
      f.entrada, f.intInicio, f.intFim, f.saida,
      f.sabEntrada, f.sabIntInicio, f.sabIntFim, f.sabSaida,
      ...listaISO.map((iso) => (estaForaNoDia(f, iso) ? "-" : getStatusDia(f, iso))),
      minParaTexto(totalMin),
    ].map(escaparCSV).join(";");
  });

  const sufixo = modoVisao === "mensal"
    ? (estado.tipoMensal === "periodo" ? `${estado.periodoInicio}_a_${estado.periodoFim}` : estado.mesRef)
    : estado.dataInicio;
  const blob = new Blob([[header, ...linhas].join("\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `escala-5x2-${modoVisao}-${sufixo}.csv`;
  a.click();
  URL.revokeObjectURL(url);
});

// Backup JSON
document.getElementById("btnBackupJson").addEventListener("click", () => {
  const blob = new Blob([JSON.stringify(estado, null, 2)], { type: "application/json;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `backup-escala-5x2-${toISO(new Date())}.json`;
  a.click();
  URL.revokeObjectURL(url);
});

// Restaurar JSON
document.getElementById("btnImportarJson").addEventListener("click", () => {
  if (modoSomenteLeitura) return;
  document.getElementById("inputImportarJson").click();
});

document.getElementById("inputImportarJson").addEventListener("change", (e) => {
  if (modoSomenteLeitura) return;
  const file = e.target.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const json = JSON.parse(String(reader.result));
      if (!confirm("Substituir os dados atuais pelos do arquivo de backup?")) return;
      estado = migrarFormatoSeNecessario(json);
      filtroSetor = "TODOS";
      salvarEstado();
      renderizar();
    } catch (_) {
      alert("Arquivo JSON inválido.");
    } finally {
      e.target.value = "";
    }
  };
  reader.readAsText(file);
});

// Limpar Tudo
document.getElementById("btnLimpar").addEventListener("click", () => {
  if (modoSomenteLeitura) return;
  if (!confirm("Apagar todos os setores, feriados e funcionários cadastrados?")) return;
  localStorage.removeItem(STORAGE_KEY);
  localStorage.removeItem(LEGACY_STORAGE_KEY);
  editandoId = null;
  filtroSetor = "TODOS";
  estado = criarEstadoVazio();
  salvarEstado();
  renderizar();
});

// Sincronização em tempo real com Firestore (após login)
function iniciarSincronizacao() {
  if (unsubscribeFirestore) return;
  renderizar();

  unsubscribeFirestore = onSnapshot(
    DOC_REF,
    (snapshot) => {
      if (snapshot.exists()) {
        estado = migrarFormatoSeNecessario(snapshot.data());
        localStorage.setItem(STORAGE_KEY, JSON.stringify(estado));
        atualizarStatusNuvem(
          modoSomenteLeitura ? "Sincronizado (somente leitura)" : "Sincronizado com Firebase",
          "ok"
        );
        renderizar();
      } else if (!carregadoDaNuvem && !modoSomenteLeitura) {
        carregadoDaNuvem = true;
        salvarEstado();
      }
    },
    (err) => {
      console.error("Erro de conexão com Firestore:", err);
      atualizarStatusNuvem("Offline (usando backup local)", "erro");
    }
  );
}

// Login e Esqueci minha senha
const loginMsgEl = document.getElementById("loginMsg");
function mostrarMsgLogin(texto, tipo) {
  loginMsgEl.textContent = texto;
  loginMsgEl.className = `login-msg ${tipo}`;
  loginMsgEl.hidden = false;
}

document.getElementById("formLogin").addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = document.getElementById("loginEmail").value.trim();
  const senha = document.getElementById("loginSenha").value;
  const btn = document.getElementById("btnEntrar");

  loginMsgEl.hidden = true;
  btn.disabled = true;
  btn.textContent = "Entrando...";

  try {
    await signInWithEmailAndPassword(auth, email, senha);
    document.getElementById("loginSenha").value = "";
  } catch (err) {
    console.error(err);
    mostrarMsgLogin("E-mail ou senha inválidos.", "erro");
  } finally {
    btn.disabled = false;
    btn.textContent = "Entrar";
  }
});

document.getElementById("btnEsqueciSenha").addEventListener("click", async () => {
  const email = document.getElementById("loginEmail").value.trim();
  if (!email) {
    mostrarMsgLogin("Digite seu e-mail acima para receber o link.", "erro");
    return;
  }
  try {
    await sendPasswordResetEmail(auth, email);
    mostrarMsgLogin("Link de redefinição enviado para seu e-mail.", "ok");
  } catch (err) {
    console.error(err);
    mostrarMsgLogin("Não foi possível enviar o e-mail de recuperação.", "erro");
  }
});

// Logout com limpeza de cache local e interface
document.getElementById("btnSair").addEventListener("click", async () => {
  if (unsubscribeFirestore) {
    unsubscribeFirestore();
    unsubscribeFirestore = null;
  }
  pararPainelUsuarios();
  modoSomenteLeitura = false;
  limparSessaoVisual();
  await signOut(auth);
});

// Sessão do usuário e validação de papel na coleção "usuarios"
onAuthStateChanged(auth, async (user) => {
  const telaLogin = document.getElementById("telaLogin");
  const btnSair = document.getElementById("btnSair");
  const userBadge = document.getElementById("usuarioLogado");

  if (user) {
    try {
      const papel = await obterPapelUsuario(user.email);
      if (!papel) {
        mostrarMsgLogin("Seu e-mail não está autorizado na lista de usuários.", "erro");
        await signOut(auth);
        return;
      }

      modoSomenteLeitura = papel !== "editor";
      telaLogin.hidden = true;
      btnSair.hidden = false;
      userBadge.textContent = user.email || "";
      userBadge.hidden = !user.email;
      aplicarModoLeituraUI();
      iniciarSincronizacao();

      if (!modoSomenteLeitura) {
        iniciarPainelUsuarios(user.email);
      } else {
        pararPainelUsuarios();
      }
    } catch (err) {
      console.error("Erro ao validar permissão:", err);
      mostrarMsgLogin("Erro ao verificar suas permissões no Firebase.", "erro");
      await signOut(auth);
    }
  } else {
    if (unsubscribeFirestore) {
      unsubscribeFirestore();
      unsubscribeFirestore = null;
    }
    pararPainelUsuarios();
    modoSomenteLeitura = false;
    limparSessaoVisual();
    aplicarModoLeituraUI();
    telaLogin.hidden = false;
    btnSair.hidden = true;
    userBadge.textContent = "";
    userBadge.hidden = true;
    atualizarStatusNuvem("Aguardando login...");
  }
});
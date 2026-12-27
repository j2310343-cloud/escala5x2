import { db, auth } from "./firebase-config.js";
import {
  doc,
  setDoc,
  onSnapshot
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import {
  signInWithEmailAndPassword,
  signOut,
  onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";

const STORAGE_KEY = "escala_5x2_clt_v4";
const DOC_REF = doc(db, "escalas", "semana-atual");
const DIAS = ["Seg", "Ter", "Qua", "Qui", "Sex", "Sáb", "Dom"];
const DIAS_CURTOS = ["D", "S", "T", "Q", "Q", "S", "S"]; // índice getDay(): 0=Dom .. 6=Sáb

const REGIME_MINUTOS_DIA = {
  42: 504, // 8h24/dia * 5 = 42h
  40: 480, // 8h00/dia * 5 = 40h
};

let editandoId = null;
let modoVisao = "semanal"; // "semanal" | "mensal"
let carregadoDaNuvem = false;
let unsubscribeFirestore = null;
let estado = carregarEstadoLocal();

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
  const a = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, "0");
  const d = String(dt.getDate()).padStart(2, "0");
  return `${a}-${m}-${d}`;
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

function diaSemanaIndex(iso) {
  // Converte JS getDay() (0=Dom..6=Sáb) para nosso padrão (0=Seg..5=Sáb, 6=Dom)
  const g = parseISO(iso).getDay();
  return g === 0 ? 6 : g - 1;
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

function obterSegundasDoMes(mesYYYYMM) {
  const dias = obterDiasDoMes(mesYYYYMM);
  const segundas = [];
  dias.forEach((iso) => {
    if (diaSemanaIndex(iso) === 0) segundas.push(iso);
  });
  return segundas;
}

function getStatusDia(func, iso) {
  if (diaSemanaIndex(iso) === 6) return "F"; // Domingo sempre fixo
  if (func.agenda && func.agenda[iso]) return func.agenda[iso];
  if (Array.isArray(func.dias)) {
    const idx = diaSemanaIndex(iso);
    if (func.dias[idx]) return func.dias[idx];
  }
  return "T";
}

function setStatusDia(func, iso, status) {
  if (!func.agenda) func.agenda = {};
  func.agenda[iso] = diaSemanaIndex(iso) === 6 ? "F" : status;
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

function migrarFormatoSeNecessario(dados) {
  const dataInicio = dados.dataInicio || obterProximaSegunda();
  const mesRef = dados.mesRef || dataInicio.slice(0, 7) || obterMesAtual();
  const funcs = Array.isArray(dados.funcionarios) ? dados.funcionarios : [];

  funcs.forEach((f) => {
    if (!f.agenda) f.agenda = {};
    if (typeof f.acordo42Confirmado !== "boolean") f.acordo42Confirmado = false;
    if (Array.isArray(f.dias) && Object.keys(f.agenda).length === 0) {
      obterDiasDaSemana(dataInicio).forEach((iso, idx) => {
        f.agenda[iso] = idx === 6 ? "F" : (f.dias[idx] || "T");
      });
    }
  });

  return {
    dataInicio,
    mesRef,
    diaFeriado: typeof dados.diaFeriado === "number" ? dados.diaFeriado : -1,
    setores: Array.isArray(dados.setores) ? dados.setores : [],
    funcionarios: funcs,
    proximoId: typeof dados.proximoId === "number" ? dados.proximoId : 1,
  };
}

function carregarEstadoLocal() {
  const salvo = localStorage.getItem(STORAGE_KEY);
  if (salvo) {
    try {
      return migrarFormatoSeNecessario(JSON.parse(salvo));
    } catch (_) {}
  }
  const inicio = obterProximaSegunda();
  return migrarFormatoSeNecessario({
    dataInicio: inicio,
    mesRef: inicio.slice(0, 7),
    diaFeriado: -1,
    setores: ["Atendimento", "Técnico"],
    funcionarios: [
      {
        id: 1, nome: "Atendimento 1", setor: "Atendimento", regime: 42,
        acordo42Confirmado: false,
        entrada: "09:00", intInicio: "12:30", intFim: "13:30", saida: "18:24",
        sabEntrada: "08:00", sabIntInicio: "12:30", sabIntFim: "13:30", sabSaida: "17:24",
        agenda: {}, dias: ["F", "T", "T", "T", "T", "T", "F"]
      },
      {
        id: 2, nome: "Atendimento 2", setor: "Atendimento", regime: 42,
        acordo42Confirmado: false,
        entrada: "08:00", intInicio: "13:30", intFim: "14:30", saida: "17:24",
        sabEntrada: "08:00", sabIntInicio: "13:30", sabIntFim: "14:30", sabSaida: "17:24",
        agenda: {}, dias: ["T", "T", "T", "F", "T", "T", "F"]
      },
      {
        id: 3, nome: "Técnico 1", setor: "Técnico", regime: 42,
        acordo42Confirmado: false,
        entrada: "08:00", intInicio: "12:00", intFim: "14:00", saida: "18:24",
        sabEntrada: "08:00", sabIntInicio: "12:00", sabIntFim: "13:00", sabSaida: "17:24",
        agenda: {}, dias: ["T", "F", "T", "T", "T", "T", "F"]
      },
      {
        id: 4, nome: "Técnico 2", setor: "Técnico", regime: 42,
        acordo42Confirmado: false,
        entrada: "08:00", intInicio: "12:00", intFim: "14:00", saida: "18:24",
        sabEntrada: "08:00", sabIntInicio: "12:00", sabIntFim: "13:00", sabSaida: "17:24",
        agenda: {}, dias: ["T", "T", "T", "T", "T", "F", "F"]
      },
    ],
    proximoId: 5,
  });
}

async function salvarEstado() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(estado));
  try {
    atualizarStatusNuvem("Salvando na nuvem...");
    await setDoc(DOC_REF, {
      ...estado,
      atualizadoEm: new Date().toISOString(),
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
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return `${sinal}${h}h${String(m).padStart(2, "0")}`;
}

function minParaHHMM(min) {
  const norm = ((min % 1440) + 1440) % 1440;
  const h = Math.floor(norm / 60);
  const m = norm % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function calcularPeriodo(entrada, intInicio, intFim, saida) {
  const ent = horaParaMin(entrada);
  let iniInt = horaParaMin(intInicio);
  let fimInt = horaParaMin(intFim);
  let sai = horaParaMin(saida);

  if (iniInt < ent) iniInt += 1440;
  if (fimInt < iniInt) fimInt += 1440;
  if (sai < fimInt) sai += 1440;

  return {
    intervaloMin: fimInt - iniInt,
    trabalhadoMin: (iniInt - ent) + (sai - fimInt),
  };
}

function calcularHorasPeriodo(func, listaISO) {
  const sem = calcularPeriodo(func.entrada, func.intInicio, func.intFim, func.saida);
  const sab = calcularPeriodo(func.sabEntrada, func.sabIntInicio, func.sabIntFim, func.sabSaida);

  let totalMin = 0;
  listaISO.forEach((iso) => {
    const idx = diaSemanaIndex(iso);
    const st = getStatusDia(func, iso);
    if (st === "T") {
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

  const saidaMin = ent + REGIME_MINUTOS_DIA[regime] + durInt;
  document.getElementById(`${prefixo}${sufixo}Saida`).value = minParaHHMM(saidaMin);
}

// Distribui folgas de Seg–Sáb equilibradas por setor para uma semana específica
function distribuirSemana(segundaISO, deslocamento = 0, aplicarFeriado = true) {
  const feriado = aplicarFeriado ? Number(estado.diaFeriado) : -1;
  const diasSemana = obterDiasDaSemana(segundaISO);

  estado.setores.forEach((setor) => {
    const equipe = estado.funcionarios.filter((f) => f.setor === setor);
    const cargaDia = [0, 0, 0, 0, 0, 0];

    equipe.forEach((func, pos) => {
      diasSemana.forEach((iso, idx) => {
        setStatusDia(func, iso, idx === 6 ? "F" : "T");
      });

      if (feriado >= 0 && feriado <= 5) {
        setStatusDia(func, diasSemana[feriado], "FE");
      }

      const candidatos = [0, 1, 2, 3, 4, 5].filter((d) => d !== feriado);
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
  if (modoVisao === "mensal") {
    const diasMes = obterDiasDoMes(estado.mesRef);
    const primeiraData = parseISO(diasMes[0]);
    const offset = primeiraData.getDay() === 0 ? -6 : 1 - primeiraData.getDay();
    primeiraData.setDate(primeiraData.getDate() + offset);

    let cursor = toISO(primeiraData);
    const ultimoISO = diasMes[diasMes.length - 1];
    let semanaIdx = 0;

    while (cursor <= ultimoISO) {
      distribuirSemana(cursor, semanaIdx, false);
      cursor = somarDias(cursor, 7);
      semanaIdx++;
    }
  } else {
    distribuirSemana(estado.dataInicio, 0, true);
  }

  salvarEstado();
  renderizar();
}

// Auditor Legal (CLT / 5x2 com domingo fixo)
function auditarEscala() {
  const alertas = [];
  const feriado = modoVisao === "semanal" ? Number(estado.diaFeriado) : -1;
  const diasSemana = obterDiasDaSemana(estado.dataInicio);

  estado.funcionarios.forEach((func) => {
    const { sem, sab, totalMin } = calcularHorasPeriodo(func, diasSemana);
    const esperadoDia = REGIME_MINUTOS_DIA[func.regime];
    const tetoSemana = func.regime * 60;
    const folgasSem = diasSemana.filter((iso) => getStatusDia(func, iso) === "F").length;

    if (modoVisao === "semanal") {
      if (folgasSem < 2) {
        alertas.push({
          tipo: "erro",
          titulo: `${func.nome} (${func.setor}): Apenas ${folgasSem} folga(s) na semana`,
          texto: `Além do domingo fixo, o regime 5x2 exige mais 1 folga rotativa entre segunda e sábado.`,
        });
      } else if (folgasSem > 2) {
        alertas.push({
          tipo: "aviso",
          titulo: `${func.nome} (${func.setor}): ${folgasSem} folgas na semana`,
          texto: `Há mais de 2 folgas semanais marcadas (incluindo o domingo). Confirme se há compensação ou banco de horas.`,
        });
      }

      if (feriado >= 0 && feriado <= 5 && getStatusDia(func, diasSemana[feriado]) === "F") {
        alertas.push({
          tipo: "erro",
          titulo: `${func.nome} (${func.setor}): Folga rotativa no feriado (${DIAS[feriado]})`,
          texto: `O feriado geralmente não substitui nem absorve a folga semanal (Lei 605/49). Marque ${DIAS[feriado]} como FE e mova a folga (F) para outro dia de Seg a Sáb.`,
        });
      }

      if (feriado >= 0 && feriado <= 5 && getStatusDia(func, diasSemana[feriado]) === "T") {
        alertas.push({
          tipo: "aviso",
          titulo: `${func.nome} (${func.setor}): Trabalhando no feriado (${DIAS[feriado]})`,
          texto: `O trabalho em feriado geralmente exige pagamento em dobro, folga compensatória ou previsão em acordo/convenção coletiva.`,
        });
      }

      if (totalMin > tetoSemana) {
        alertas.push({
          tipo: "erro",
          titulo: `${func.nome} (${func.setor}): Excesso semanal (${minParaTexto(totalMin)} / ${func.regime}h00)`,
          texto: `A semana ultrapassa o limite em ${minParaTexto(totalMin - tetoSemana)}.`,
        });
      }
    } else {
      const segundas = obterSegundasDoMes(estado.mesRef);
      segundas.forEach((segISO) => {
        const semISO = obterDiasDaSemana(segISO);
        const fCount = semISO.filter((iso) => getStatusDia(func, iso) === "F").length;
        if (fCount < 2) {
          alertas.push({
            tipo: "erro",
            titulo: `${func.nome} (${func.setor}): Semana de ${formatarDiaMes(segISO)} com ${fCount} folga(s)`,
            texto: `Aloque mais 1 folga rotativa entre segunda e sábado nessa semana (ou clique em "Gerar Rodízio Mensal").`,
          });
        }
      });

      // Crítica do total de folgas (F) no mês fechado (FE não entra na conta)
      const diasMes = obterDiasDoMes(estado.mesRef);
      const folgasMes = diasMes.filter((iso) => getStatusDia(func, iso) === "F").length;
      const feriadosMes = diasMes.filter((iso) => getStatusDia(func, iso) === "FE").length;
      const domingosMes = diasMes.filter((iso) => diaSemanaIndex(iso) === 6).length;
      const refMensal = domingosMes >= 5 ? 9 : 8;

      if (folgasMes < 8) {
        alertas.push({
          tipo: "erro",
          titulo: `${func.nome} (${func.setor}): Apenas ${folgasMes} folga(s) no mês (${estado.mesRef})`,
          texto: `Na escala 5x2, um mês completo costuma exigir no mínimo 8 folgas (F), sem contar feriados (${feriadosMes} FE neste mês). Sugestão: clique em "Gerar Rodízio Mensal" ou adicione ${8 - folgasMes} folga(s) rotativa(s).`,
        });
      } else if (folgasMes < refMensal) {
        alertas.push({
          tipo: "aviso",
          titulo: `${func.nome} (${func.setor}): ${folgasMes} folgas no mês (${domingosMes} domingos em ${estado.mesRef})`,
          texto: `Como este mês tem 5 domingos, o esperado na escala 5x2 costuma ser de 9 a 10 folgas (F). Confira se a última/primeira semana não ficou sem folga rotativa.`,
        });
      } else if (folgasMes > 10) {
        alertas.push({
          tipo: "aviso",
          titulo: `${func.nome} (${func.setor}): ${folgasMes} folgas no mês (${estado.mesRef})`,
          texto: `O total está acima da faixa típica de 8 a 10 folgas da escala 5x2. Confirme se há compensação, férias ou banco de horas.`,
        });
      }
    }

    [
      { label: "Seg–Sex", dados: sem },
      { label: "Sábado", dados: sab },
    ].forEach(({ label, dados }) => {
      if (dados.trabalhadoMin > 360) {
        if (dados.intervaloMin < 60) {
          alertas.push({
            tipo: "erro",
            titulo: `${func.nome} (${func.setor}): Intervalo curto no ${label} (${minParaTexto(dados.intervaloMin)})`,
            texto: `Para jornada acima de 6h/dia, o art. 71 da CLT exige no mínimo 1h00 de intervalo (redução só via acordo/convenção coletiva).`,
          });
        } else if (dados.intervaloMin > 120) {
          alertas.push({
            tipo: "aviso",
            titulo: `${func.nome} (${func.setor}): Intervalo acima de 2h no ${label} (${minParaTexto(dados.intervaloMin)})`,
            texto: `Pelo art. 71 da CLT, intervalos superiores a 2h00 exigem previsão em acordo escrito ou convenção coletiva.`,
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
        });
      }
    });

    if (getStatusDia(func, diasSemana[4]) === "T" && getStatusDia(func, diasSemana[5]) === "T") {
      const descansoMin = (horaParaMin(func.sabEntrada) + 1440) - horaParaMin(func.saida);
      if (descansoMin < 660) {
        alertas.push({
          tipo: "erro",
          titulo: `${func.nome} (${func.setor}): Interjornada curta Sex→Sáb (${minParaTexto(descansoMin)})`,
          texto: `O art. 66 da CLT exige no mínimo 11h00 de descanso entre jornadas.`,
        });
      }
    }

    // Aviso individual de Acordo/CCT para regime de 42h
    if (func.regime === 42 && !func.acordo42Confirmado) {
      alertas.push({
        tipo: "aviso",
        titulo: `${func.nome} (${func.setor}): Regime 42h semanais (8h24/dia)`,
        texto: `Confirme se há acordo ou convenção coletiva vigente autorizando os 24 min diários acima do limite padrão de 8h/dia.`,
        confirmar42Id: func.id,
      });
    }
  });

  if (modoVisao === "semanal") {
    estado.setores.forEach((setor) => {
      const equipe = estado.funcionarios.filter((f) => f.setor === setor);
      if (equipe.length < 2) return;

      const folgasSegSab = [0, 1, 2, 3, 4, 5].map((idx) =>
        equipe.filter((f) => getStatusDia(f, diasSemana[idx]) === "F").length
      );
      const maxF = Math.max(...folgasSegSab);
      const minF = Math.min(...folgasSegSab);

      if (maxF >= equipe.length) {
        const diasVazios = folgasSegSab
          .map((q, i) => (q >= equipe.length ? DIAS[i] : null))
          .filter(Boolean)
          .join(", ");
        alertas.push({
          tipo: "erro",
          titulo: `Setor "${setor}": Equipe inteira de folga em ${diasVazios}`,
          texto: `O setor ficará descoberto neste dia útil. Clique em "Distribuir Folgas (Seg–Sáb)".`,
        });
      } else if (maxF - minF >= 2) {
        alertas.push({
          tipo: "aviso",
          titulo: `Setor "${setor}": Folgas rotativas desiguais entre Seg e Sáb`,
          texto: `Pico de ${maxF} folgas em um dia enquanto outro tem ${minF}. Sugestão: redistribua as folgas.`,
        });
      }
    });
  }

  if (alertas.length === 0) {
    alertas.push({
      tipo: "ok",
      titulo: "Escala e horários sem inconsistências!",
      texto: "Domingo fixo mantido, folgas rotativas equilibradas e jornadas/intervalos dentro dos parâmetros validados.",
    });
  }

  return alertas;
}

function atualizarControlesVisao() {
  const isMensal = modoVisao === "mensal";
  document.getElementById("btnViewSemanal").classList.toggle("active", !isMensal);
  document.getElementById("btnViewMensal").classList.toggle("active", isMensal);
  document.getElementById("wrapDataInicio").hidden = isMensal;
  document.getElementById("wrapMesRef").hidden = !isMensal;
  document.getElementById("diaFeriado").disabled = isMensal;
  document.getElementById("btnGerar").textContent = isMensal
    ? "Gerar Rodízio Mensal"
    : "Distribuir Folgas (Seg–Sáb)";
  document.getElementById("tituloQuadro").textContent = isMensal
    ? `Quadro da Escala 5x2 — Mensal (${estado.mesRef})`
    : `Quadro da Escala 5x2 — Semanal (${formatarDataBR(estado.dataInicio)})`;
}

function renderizar() {
  document.getElementById("dataInicio").value = estado.dataInicio || "";
  document.getElementById("mesRef").value = estado.mesRef || obterMesAtual();
  document.getElementById("diaFeriado").value = String(estado.diaFeriado);
  atualizarControlesVisao();

  // Tags de setores e select em ordem alfabética (pt-BR)
  const listaSetores = document.getElementById("listaSetores");
  listaSetores.innerHTML = "";
  const selectSetor = document.getElementById("funcSetor");
  selectSetor.innerHTML = "";

  const setoresOrdenados = ordenarSetores(estado.setores);

  setoresOrdenados.forEach((setor) => {
    const qtd = estado.funcionarios.filter((f) => f.setor === setor).length;

    const tag = document.createElement("span");
    tag.className = "tag";

    const label = document.createElement("span");
    label.textContent = `${setor} (${qtd})`;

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

    tag.append(label, btnEdit, btnDel);
    listaSetores.appendChild(tag);

    const opt = document.createElement("option");
    opt.value = setor;
    opt.textContent = setor;
    selectSetor.appendChild(opt);
  });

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
        ${DIAS.map((d, i) =>
          `<th class="${i === 6 ? "col-dom" : ""}">${d}${i === 6 ? " (Fixo)" : ""}<br><small>${formatarDiaMes(diasSemana[i])}</small></th>`
        ).join("")}
        <th>Horas Sem.</th>
        <th>Ações</th>
      </tr>
    `;

    ordenarFuncionarios(estado.funcionarios).forEach((func) => {
      const { sem, sab, totalMin } = calcularHorasPeriodo(func, diasSemana);
      const emEdicao = editandoId === func.id;

      const setorOptions = setoresOrdenados
        .map((s) => `<option value="${s}" ${s === func.setor ? "selected" : ""}>${s}</option>`)
        .join("");

      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td class="left">${emEdicao ? `<select class="select-inline" data-edit="setor">${setorOptions}</select>` : func.setor}</td>
        <td class="left">${emEdicao ? `<input type="text" class="input-inline" data-edit="nome" value="${func.nome.replace(/"/g, "&quot;")}" />` : func.nome}</td>
        <td>${emEdicao ? `<select class="select-inline" data-edit="regime"><option value="42" ${func.regime === 42 ? "selected" : ""}>42h</option><option value="40" ${func.regime === 40 ? "selected" : ""}>40h</option></select>` : `${func.regime}h`}</td>
        <td class="horario-cell">${
          emEdicao
            ? `<div class="edit-grid">
                 <input type="time" data-edit="entrada" value="${func.entrada}" />
                 <input type="time" data-edit="intInicio" value="${func.intInicio}" />
                 <input type="time" data-edit="intFim" value="${func.intFim}" />
                 <input type="time" data-edit="saida" value="${func.saida}" />
               </div>`
            : `${func.entrada}–${func.saida}<br><small>Int: ${func.intInicio}–${func.intFim} (${minParaTexto(sem.intervaloMin)})</small>`
        }</td>
        <td class="horario-cell">${
          emEdicao
            ? `<div class="edit-grid">
                 <input type="time" data-edit="sabEntrada" value="${func.sabEntrada}" />
                 <input type="time" data-edit="sabIntInicio" value="${func.sabIntInicio}" />
                 <input type="time" data-edit="sabIntFim" value="${func.sabIntFim}" />
                 <input type="time" data-edit="sabSaida" value="${func.sabSaida}" />
               </div>`
            : `${func.sabEntrada}–${func.sabSaida}<br><small>Int: ${func.sabIntInicio}–${func.sabIntFim} (${minParaTexto(sab.intervaloMin)})</small>`
        }</td>
        <td>${minParaTexto(sem.trabalhadoMin)}<br><small>Sáb: ${minParaTexto(sab.trabalhadoMin)}</small></td>
        ${diasSemana.map((iso, idx) => {
          const val = getStatusDia(func, iso);
          if (idx === 6) return `<td class="cell-locked" title="Domingo fixo (DSR)">F</td>`;
          return `<td class="cell-status status-${val}" data-id="${func.id}" data-iso="${iso}" title="${formatarDataBR(iso)} — Clique para alternar T / F / FE">${val}</td>`;
        }).join("")}
        <td><strong>${minParaTexto(totalMin)}</strong></td>
        <td>
          <div class="acoes-cell">
            <button class="btn btn-secondary btn-sm" data-editar="${func.id}">${emEdicao ? "Salvar" : "Editar"}</button>
            <button class="btn btn-danger btn-sm" data-del="${func.id}">Remover</button>
          </div>
        </td>
      `;
      tbody.appendChild(tr);
    });
  } else {
    // Visão Mensal com coluna de Horários
    const diasMes = obterDiasDoMes(estado.mesRef);
    thead.innerHTML = `
      <tr>
        <th>Setor</th>
        <th>Funcionário</th>
        <th>Horário (Seg–Sex / Sáb)</th>
        ${diasMes.map((iso) => {
          const dt = parseISO(iso);
          const isDom = dt.getDay() === 0;
          const dNum = String(dt.getDate()).padStart(2, "0");
          return `<th class="col-dia-mes ${isDom ? "col-dom" : ""}">${dNum}<br>${DIAS_CURTOS[dt.getDay()]}</th>`;
        }).join("")}
        <th>Folgas</th>
        <th>Horas Mês</th>
      </tr>
    `;

    const ordenados = ordenarFuncionarios(estado.funcionarios);

    ordenados.forEach((func) => {
      const { totalMin } = calcularHorasPeriodo(func, diasMes);
      const totalFolgas = diasMes.filter((iso) => getStatusDia(func, iso) === "F").length;

      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td class="left">${func.setor}</td>
        <td class="left"><strong>${func.nome}</strong></td>
        <td class="horario-compacto">
          Seg–Sex: ${func.entrada}–${func.saida} (${func.intInicio}–${func.intFim})<br>
          <small>Sáb: ${func.sabEntrada}–${func.sabSaida} (${func.sabIntInicio}–${func.sabIntFim})</small>
        </td>
        ${diasMes.map((iso) => {
          const isDom = diaSemanaIndex(iso) === 6;
          const val = getStatusDia(func, iso);
          if (isDom) return `<td class="cell-locked" title="${formatarDataBR(iso)} — Domingo fixo">F</td>`;
          return `<td class="cell-status status-${val}" data-id="${func.id}" data-iso="${iso}" title="${formatarDataBR(iso)} — Clique para alternar T / F / FE">${val}</td>`;
        }).join("")}
        <td><strong>${totalFolgas}</strong></td>
        <td><strong>${minParaTexto(totalMin)}</strong></td>
      `;
      tbody.appendChild(tr);
    });
  }

  document.getElementById("resumoGeral").textContent =
    `${estado.setores.length} setor(es) • ${estado.funcionarios.length} funcionário(s)`;

  const painelAlertas = document.getElementById("painelAlertas");
  painelAlertas.innerHTML = "";
  auditarEscala().forEach((a) => {
    const div = document.createElement("div");
    div.className = `alerta alerta-${a.tipo}`;
    div.innerHTML = `<strong>${a.titulo}</strong>${a.texto}`;

    if (a.confirmar42Id) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-secondary btn-sm";
      btn.style.marginTop = "0.45rem";
      btn.dataset.confirmar42 = a.confirmar42Id;
      btn.textContent = "Confirmar Acordo/CCT deste funcionário";
      div.appendChild(btn);
    }

    painelAlertas.appendChild(div);
  });
}

// Folha A4 (Paisagem) — sem Setor, Folgas e Horas para ganhar espaço
function gerarFolhaA4() {
  const folha = document.getElementById("folhaA4");
  const hojeBR = new Date().toLocaleDateString("pt-BR");
  const ordenados = ordenarFuncionarios(estado.funcionarios);

  let tabelaHtml = "";
  let periodoTxt = "";

  if (modoVisao === "semanal") {
    const diasSemana = obterDiasDaSemana(estado.dataInicio);
    periodoTxt = `${formatarDataBR(diasSemana[0])} a ${formatarDataBR(diasSemana[6])}`;
    const cabDias = DIAS.map((d, i) =>
      `<th class="${i === 6 ? "col-dom" : ""}">${d}<br><small>${formatarDiaMes(diasSemana[i])}</small></th>`
    ).join("");

    const linhas = ordenados.map((f) => {
      return `
        <tr>
          <td class="left"><strong>${f.nome}</strong></td>
          <td>${f.regime}h</td>
          <td>${f.entrada}–${f.saida} (Int: ${f.intInicio}–${f.intFim})</td>
          <td>${f.sabEntrada}–${f.sabSaida} (Int: ${f.sabIntInicio}–${f.sabIntFim})</td>
          ${diasSemana.map((iso, i) => {
            const val = getStatusDia(f, iso);
            return i === 6
              ? `<td class="col-dom">F</td>`
              : `<td class="status-${val}"><strong>${val}</strong></td>`;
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
        <tbody>${linhas || `<tr><td colspan="11">Nenhum funcionário cadastrado.</td></tr>`}</tbody>
      </table>
    `;
  } else {
    const diasMes = obterDiasDoMes(estado.mesRef);
    const [ano, mes] = estado.mesRef.split("-");
    periodoTxt = `Mês ${mes}/${ano}`;

    const cabDias = diasMes.map((iso) => {
      const dt = parseISO(iso);
      const isDom = dt.getDay() === 0;
      const dNum = String(dt.getDate()).padStart(2, "0");
      return `<th class="${isDom ? "col-dom" : ""}">${dNum}<br>${DIAS_CURTOS[dt.getDay()]}</th>`;
    }).join("");

    const linhas = ordenados.map((f) => {
      return `
        <tr>
          <td class="left"><strong>${f.nome}</strong></td>
          <td class="horario-compacto-a4">
            ${f.entrada}–${f.saida} (${f.intInicio}–${f.intFim})<br>
            Sáb: ${f.sabEntrada}–${f.sabSaida} (${f.sabIntInicio}–${f.sabIntFim})
          </td>
          ${diasMes.map((iso) => {
            const isDom = diaSemanaIndex(iso) === 6;
            const val = getStatusDia(f, iso);
            return isDom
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
        <tbody>${linhas || `<tr><td colspan="${diasMes.length + 2}">Nenhum funcionário cadastrado.</td></tr>`}</tbody>
      </table>
    `;
  }

  folha.innerHTML = `
    <div class="a4-header">
      <div>
        <h2>Escala de Trabalho 5x2 — ${modoVisao === "mensal" ? "Mensal" : "Semanal"} (Domingo Fixo)</h2>
        <p>${estado.setores.length} setor(es) • ${estado.funcionarios.length} funcionário(s)</p>
      </div>
      <div class="a4-meta">
        <div><strong>Período:</strong> ${periodoTxt}</div>
        <div><strong>Emitido em:</strong> ${hojeBR}</div>
      </div>
    </div>

    <div class="legenda" style="margin-bottom: 0.2rem; font-size: 0.76rem;">
      <span><span class="badge badge-T">T</span> Trabalho</span>
      <span><span class="badge badge-F">F</span> Folga Semanal (DSR)</span>
      <span><span class="badge badge-FE">FE</span> Feriado</span>
    </div>

    ${tabelaHtml}

    <div class="a4-footer">
      <div class="a4-assinatura">Responsável pela Escala / Gestão</div>
      <div class="a4-assinatura">Ciência da Equipe / RH</div>
      <div class="a4-assinatura">Data: ____/____/______</div>
    </div>
  `;
}

// Alternar Semanal / Mensal
document.getElementById("btnViewSemanal").addEventListener("click", () => {
  modoVisao = "semanal";
  renderizar();
});

document.getElementById("btnViewMensal").addEventListener("click", () => {
  modoVisao = "mensal";
  renderizar();
});

// Editar / Excluir Setor
document.getElementById("listaSetores").addEventListener("click", (e) => {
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
  const cell = e.target.closest("td.cell-status");
  if (cell) {
    const id = Number(cell.dataset.id);
    const iso = cell.dataset.iso;
    const func = estado.funcionarios.find((f) => f.id === id);
    if (!func || !iso || diaSemanaIndex(iso) === 6) return;

    const atual = getStatusDia(func, iso);
    const ordem = ["T", "F", "FE"];
    setStatusDia(func, iso, ordem[(ordem.indexOf(atual) + 1) % ordem.length]);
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
        if (regimeAntigo !== 42 && func.regime === 42) {
          func.acordo42Confirmado = false;
        }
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
  const btn = e.target.closest("button[data-confirmar42]");
  if (!btn) return;
  const id = Number(btn.dataset.confirmar42);
  const func = estado.funcionarios.find((f) => f.id === id);
  if (!func) return;

  func.acordo42Confirmado = true;
  salvarEstado();
  renderizar();
});

// Controles de período
document.getElementById("dataInicio").addEventListener("change", (e) => {
  if (!e.target.value) return;
  estado.dataInicio = e.target.value;
  estado.mesRef = e.target.value.slice(0, 7);
  salvarEstado();
  renderizar();
});

document.getElementById("mesRef").addEventListener("change", (e) => {
  if (!e.target.value) return;
  estado.mesRef = e.target.value;
  salvarEstado();
  renderizar();
});

document.getElementById("diaFeriado").addEventListener("change", (e) => {
  estado.diaFeriado = Number(e.target.value);
  salvarEstado();
  renderizar();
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

document.getElementById("btnImprimirAgora").addEventListener("click", () => {
  window.print();
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") document.getElementById("modalA4").hidden = true;
});

document.getElementById("btnExportar").addEventListener("click", () => {
  const listaISO = modoVisao === "mensal"
    ? obterDiasDoMes(estado.mesRef)
    : obterDiasDaSemana(estado.dataInicio);

  const header = [
    "Setor", "Funcionario", "Regime",
    "SegSex_Entrada", "SegSex_IntInicio", "SegSex_IntFim", "SegSex_Saida",
    "Sab_Entrada", "Sab_IntInicio", "Sab_IntFim", "Sab_Saida",
    ...listaISO.map((iso) => formatarDiaMes(iso)),
    "Horas"
  ].join(";");

  const linhas = ordenarFuncionarios(estado.funcionarios).map((f) => {
    const { totalMin } = calcularHorasPeriodo(f, listaISO);
    return [
      f.setor, f.nome, `${f.regime}h`,
      f.entrada, f.intInicio, f.intFim, f.saida,
      f.sabEntrada, f.sabIntInicio, f.sabIntFim, f.sabSaida,
      ...listaISO.map((iso) => getStatusDia(f, iso)),
      minParaTexto(totalMin),
    ].join(";");
  });

  const sufixo = modoVisao === "mensal" ? estado.mesRef : estado.dataInicio;
  const blob = new Blob([[header, ...linhas].join("\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `escala-5x2-${modoVisao}-${sufixo}.csv`;
  a.click();
  URL.revokeObjectURL(url);
});

document.getElementById("btnLimpar").addEventListener("click", () => {
  if (!confirm("Apagar todos os setores e funcionários cadastrados?")) return;
  localStorage.removeItem(STORAGE_KEY);
  editandoId = null;
  const inicio = obterProximaSegunda();
  estado = {
    dataInicio: inicio,
    mesRef: inicio.slice(0, 7),
    diaFeriado: -1,
    setores: [],
    funcionarios: [],
    proximoId: 1,
  };
  salvarEstado();
  renderizar();
});

// Sincronização em tempo real com Firestore (somente após login)
function iniciarSincronizacao() {
  if (unsubscribeFirestore) return;
  renderizar();

  unsubscribeFirestore = onSnapshot(
    DOC_REF,
    (snapshot) => {
      if (snapshot.exists()) {
        estado = migrarFormatoSeNecessario(snapshot.data());
        localStorage.setItem(STORAGE_KEY, JSON.stringify(estado));
        atualizarStatusNuvem("Sincronizado com Firebase", "ok");
        renderizar();
      } else if (!carregadoDaNuvem) {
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

// Login
document.getElementById("formLogin").addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = document.getElementById("loginEmail").value.trim();
  const senha = document.getElementById("loginSenha").value;
  const erroEl = document.getElementById("loginErro");
  const btn = document.getElementById("btnEntrar");

  erroEl.hidden = true;
  btn.disabled = true;
  btn.textContent = "Entrando...";

  try {
    await signInWithEmailAndPassword(auth, email, senha);
  } catch (err) {
    console.error(err);
    erroEl.textContent = "E-mail ou senha inválidos.";
    erroEl.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = "Entrar";
  }
});

// Logout
document.getElementById("btnSair").addEventListener("click", async () => {
  if (unsubscribeFirestore) {
    unsubscribeFirestore();
    unsubscribeFirestore = null;
  }
  await signOut(auth);
});

// Observa se há usuário logado
onAuthStateChanged(auth, (user) => {
  const telaLogin = document.getElementById("telaLogin");
  const btnSair = document.getElementById("btnSair");

  if (user) {
    telaLogin.hidden = true;
    btnSair.hidden = false;
    iniciarSincronizacao();
  } else {
    telaLogin.hidden = false;
    btnSair.hidden = true;
    atualizarStatusNuvem("Aguardando login...");
  }
});
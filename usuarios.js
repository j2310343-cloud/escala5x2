import { db } from "./firebase-config.js";
import {
  collection,
  doc,
  getDoc,
  setDoc,
  deleteDoc,
  onSnapshot
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

const USERS_COL = collection(db, "usuarios");
let unsubscribeUsuarios = null;
let emailLogadoAtual = "";

function escaparTexto(valor) {
  return String(valor ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Consulta o papel do usuário logado diretamente no Firestore
export async function obterPapelUsuario(email) {
  const emailNorm = (email || "").trim().toLowerCase();
  if (!emailNorm) return null;

  const snap = await getDoc(doc(db, "usuarios", emailNorm));
  if (!snap.exists()) return null;

  const papel = snap.data().papel;
  return papel === "editor" || papel === "leitor" ? papel : null;
}

export function pararPainelUsuarios() {
  if (unsubscribeUsuarios) {
    unsubscribeUsuarios();
    unsubscribeUsuarios = null;
  }
  emailLogadoAtual = "";
  const lista = document.getElementById("listaUsuarios");
  if (lista) lista.innerHTML = "";
}

export function iniciarPainelUsuarios(emailLogado) {
  emailLogadoAtual = (emailLogado || "").trim().toLowerCase();
  const modal = document.getElementById("modalUsuarios");
  const btnAbrir = document.getElementById("btnAbrirUsuarios");
  const btnFechar = document.getElementById("btnFecharUsuarios");
  const form = document.getElementById("formUsuario");
  const listaEl = document.getElementById("listaUsuarios");

  if (!modal || !btnAbrir || !btnFechar || !form || !listaEl) return;

  // Evita duplicar listeners se trocar de conta sem recarregar
  if (!btnAbrir.dataset.bound) {
    btnAbrir.dataset.bound = "1";

    btnAbrir.addEventListener("click", () => {
      modal.hidden = false;
    });

    btnFechar.addEventListener("click", () => {
      modal.hidden = true;
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") modal.hidden = true;
    });

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const email = document.getElementById("usrEmail").value.trim().toLowerCase();
      const nome = document.getElementById("usrNome").value.trim();
      const papel = document.getElementById("usrPapel").value === "editor" ? "editor" : "leitor";

      if (!email || !email.includes("@")) {
        alert("Informe um e-mail válido.");
        return;
      }

      if (email === emailLogadoAtual && papel !== "editor") {
        alert("Você não pode rebaixar o seu próprio acesso de editor.");
        return;
      }

      try {
        await setDoc(doc(db, "usuarios", email), {
          nome: nome || email.split("@")[0],
          papel,
          atualizadoEm: new Date().toISOString(),
          atualizadoPor: emailLogadoAtual,
        });
        form.reset();
      } catch (err) {
        console.error("Erro ao salvar usuário:", err);
        alert("Não foi possível salvar o usuário. Verifique suas permissões.");
      }
    });

    listaEl.addEventListener("click", async (e) => {
      const btnTrocar = e.target.closest("button[data-toggle-papel]");
      if (btnTrocar) {
        const emailAlvo = btnTrocar.dataset.togglePapel;
        const papelAtual = btnTrocar.dataset.papelAtual;
        const novoPapel = papelAtual === "editor" ? "leitor" : "editor";

        if (emailAlvo === emailLogadoAtual && novoPapel !== "editor") {
          alert("Você não pode rebaixar o seu próprio acesso de editor.");
          return;
        }

        try {
          await setDoc(
            doc(db, "usuarios", emailAlvo),
            {
              papel: novoPapel,
              atualizadoEm: new Date().toISOString(),
              atualizadoPor: emailLogadoAtual,
            },
            { merge: true }
          );
        } catch (err) {
          console.error("Erro ao alterar papel:", err);
          alert("Não foi possível alterar a permissão.");
        }
        return;
      }

      const btnDel = e.target.closest("button[data-del-usuario]");
      if (btnDel) {
        const emailAlvo = btnDel.dataset.delUsuario;
        if (emailAlvo === emailLogadoAtual) {
          alert("Você não pode remover o seu próprio usuário.");
          return;
        }
        if (!confirm(`Remover o acesso de "${emailAlvo}"?\n(A conta continua no Authentication até você excluí-la lá, mas ela não consegue mais ler nem editar a escala.)`)) {
          return;
        }
        try {
          await deleteDoc(doc(db, "usuarios", emailAlvo));
        } catch (err) {
          console.error("Erro ao remover usuário:", err);
          alert("Não foi possível remover o usuário.");
        }
      }
    });
  }

  if (unsubscribeUsuarios) unsubscribeUsuarios();
  unsubscribeUsuarios = onSnapshot(
    USERS_COL,
    (snap) => {
      const itens = [];
      snap.forEach((d) => itens.push({ email: d.id, ...d.data() }));
      itens.sort((a, b) => a.email.localeCompare(b.email, "pt-BR"));

      listaEl.innerHTML = "";
      if (itens.length === 0) {
        listaEl.innerHTML = `<div class="ausencia-vazia">Nenhum usuário cadastrado.</div>`;
        return;
      }

      itens.forEach((u) => {
        const row = document.createElement("div");
        row.className = "usuario-item";
        const isEu = u.email === emailLogadoAtual;
        const badgeCls = u.papel === "editor" ? "papel-editor" : "papel-leitor";
        const papelTxt = u.papel === "editor" ? "Editor" : "Leitor";

        row.innerHTML = `
          <div class="usuario-info">
            <strong>${escaparTexto(u.nome || u.email)} ${isEu ? "<small>(você)</small>" : ""}</strong>
            <span>${escaparTexto(u.email)}</span>
          </div>
          <div class="usuario-acoes">
            <span class="papel-badge ${badgeCls}">${papelTxt}</span>
            <button type="button" class="btn btn-secondary btn-sm" data-toggle-papel="${escaparTexto(u.email)}" data-papel-atual="${escaparTexto(u.papel)}" ${isEu ? "disabled" : ""}>
              ${u.papel === "editor" ? "Tornar Leitor" : "Tornar Editor"}
            </button>
            <button type="button" class="btn btn-danger btn-sm" data-del-usuario="${escaparTexto(u.email)}" ${isEu ? "disabled" : ""}>
              Remover
            </button>
          </div>
        `;
        listaEl.appendChild(row);
      });
    },
    (err) => {
      console.error("Erro ao listar usuários:", err);
      listaEl.innerHTML = `<div class="ausencia-vazia">Sem permissão para listar usuários.</div>`;
    }
  );
}
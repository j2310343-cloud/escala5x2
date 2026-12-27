import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import { getFirestore } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";

const firebaseConfig = {
  apiKey: "AIzaSyCpUGqdKpu2igiXKdBosq_GMLxSSJTjEDE",
  authDomain: "escala5x2-b20d3.firebaseapp.com",
  projectId: "escala5x2-b20d3",
  storageBucket: "escala5x2-b20d3.firebasestorage.app",
  messagingSenderId: "75412013429",
  appId: "1:75412013429:web:ae9caf939d8166779ad33c"
};

const app = initializeApp(firebaseConfig);
export const db = getFirestore(app);
export const auth = getAuth(app);
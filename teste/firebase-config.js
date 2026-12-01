// 1) No console do Firebase: Configurações do projeto (engrenagem) → Seus apps → app da Web (</>).
// 2) Copie o bloco "firebaseConfig" que aparece lá e cole no lugar do exemplo abaixo.
window.FIREBASE_CONFIG = {
  apiKey: "AIzaSyBYIW_wsxI103NdeMONleDOr_d5M_fdAP0",
  authDomain: "fvs-obras-teste.firebaseapp.com",
  projectId: "fvs-obras-teste",
  storageBucket: "fvs-obras-teste.firebasestorage.app",
  messagingSenderId: "449438597199",
  appId: "1:449438597199:web:88bb5c3fc86cb1deef2a3a"
};

// E-mail(s) do administrador: pode tudo, inclusive liberar a equipe e fazer backup.
// Se mudar aqui, mude também no arquivo firestore.rules.
window.ADMIN_EMAILS = ["jr.alvani22@gmail.com"];

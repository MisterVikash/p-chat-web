// P-Chat web client configuration.
//
// Everything in this file is public. It identifies the backend and the Firebase
// project; it holds no secret. The service account key never comes near this
// file or this folder.
//
// Fill in the Firebase web config after creating the Firebase project and
// enabling Google sign-in (Firebase console > Project settings > Your apps >
// Web app > SDK setup and configuration). Until apiKey is filled in, the app
// uses the local development login instead, which only works against a server
// running with AUTH_MODE=dual.
window.PCHAT_CONFIG = {
  // Base URL of the Pixel Chat server, no trailing slash.
  serverUrl: 'https://pixelchat-server.go.altare.global',

  // Firebase web config (public, safe in the repo: it identifies the project,
  // it is not a credential). This is the real P-Chat project.
  firebase: {
    apiKey: 'AIzaSyAZELFJ-tOSBXhMQ5cc2UeAkuVDb9XFObg',
    authDomain: 'p-chat-1d4b0.firebaseapp.com',
    projectId: 'p-chat-1d4b0',
    storageBucket: 'p-chat-1d4b0.firebasestorage.app',
    messagingSenderId: '299082594454',
    appId: '1:299082594454:web:f0a631020243b7772d2ab7',
  },

  // The web OAuth client Google uses for the one-tap / "Continue as" button.
  // Public, like the rest of this file: it identifies the app to Google.
  googleClientId:
    '299082594454-6q15b6ointtbk0l2u2h2gktska36g3.apps.googleusercontent.com',

  // Public web push key (Firebase console > Project settings > Cloud Messaging
  // > Web Push certificates). Public, like the rest of this file.
  vapidKey:
    'BAPcz1wMCYhLgisUnIbcZVMpz8LNSMzurMUYdzJwxW6vu_z5ZcmuNi_AjCMdZkN9p1hpadFoARw_dDEvqCw-CyM',

  // Show the "local development login" panel on the sign-in screen.
  // Turn this off for a build that real users get.
  enableDevLogin: false,
};

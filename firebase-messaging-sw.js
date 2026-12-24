/* P-Chat service worker: wakes the app when a message is waiting.
 *
 * It carries nothing about the message. The server only knows "something is
 * waiting", and that is all it sends; the app fetches and decrypts the message
 * itself when it opens.
 */
importScripts('https://www.gstatic.com/firebasejs/11.0.2/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/11.0.2/firebase-messaging-compat.js');

firebase.initializeApp({
  apiKey: 'AIzaSYAZELFJ-tOSBXhMQ5cc2UeAkuVDb9XFObg',
  authDomain: 'p-chat-1d4b0.firebaseapp.com',
  projectId: 'p-chat-1d4b0',
  storageBucket: 'p-chat-1d4b0.firebasestorage.app',
  messagingSenderId: '299082594454',
  appId: '1:299082594454:web:f0a631020243b7772d2ab7',
});

const messaging = firebase.messaging();

messaging.onBackgroundMessage(() => {
  self.registration.showNotification('P-Chat', {
    body: 'A new message is waiting.',
    tag: 'p-chat-message',
    renotify: true,
  });
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      const open = clients.find((client) => 'focus' in client);
      if (open) return open.focus();
      return self.clients.openWindow('/p-chat-web/');
    }),
  );
});

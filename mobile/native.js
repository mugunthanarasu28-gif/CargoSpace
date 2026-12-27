// Bridge between the shared web screens (../public/app.js) and the phone. Bundled into www/native.js by build.mjs.
import { App } from '@capacitor/app';
import { Keyboard } from '@capacitor/keyboard';
import { Preferences } from '@capacitor/preferences';

const KEY = 'token';
window.CargoNative = {
  loadToken: async () => (await Preferences.get({ key: KEY })).value,
  saveToken: (token) => (token ? Preferences.set({ key: KEY, value: token }) : Preferences.remove({ key: KEY })),
  onResume: (fn) => App.addListener('resume', fn),
  // Android's Back button. fn returns false when there is nothing left to go back to.
  onBack: (fn) => App.addListener('backButton', () => { if (fn() === false) App.minimizeApp(); }),
};
const keyboard = (open) => () => document.body.classList.toggle('keyboard-open', open);
Keyboard.addListener('keyboardWillShow', keyboard(true));
Keyboard.addListener('keyboardWillHide', keyboard(false));

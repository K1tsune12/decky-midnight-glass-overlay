// Blurs the game behind Steam menus using gamescope's compositor blur.
//
// SteamUI already has a small store that turns gamescope blur on for a few of
// its own dialogs: it keeps a ref count and calls
// `GamescopeService.SetBlurParams({ mode: 1, radius: 32 })` while the count is
// above zero, and `SetBlurParams({ mode: 0 })` otherwise. Mode 1 only blurs the
// game while Steam is drawn on top of it, so it is exactly "blur behind menus".
//
// We override that store's ApplyBlurState on the instance: when Steam itself
// wants blur we defer to the original; otherwise we keep mode 1 with the
// user's radius instead of turning blur off.
//
// Steam also sets m_bForceSuppressBlur whenever the display is external (a TV
// or a monitor; the Deck's own screen never is), which turns every blur off,
// its own included. While the plugin is on we ignore that flag, so the blur
// works on a TV and on a docked Deck too. Blurring a 4K game costs some frames
// while the blur is on, which by default is only while Steam draws over it.
//
// Mode 1 also blurs the game behind gamescope's own overlays, like the
// performance overlay (MangoHud). With "blur while playing" off, blur is only
// kept while Steam draws something over the game (a menu or a notification
// toast), so the performance overlay stays sharp during gameplay. A toast gets
// its own, usually lighter, radius: gamescope blurs the whole game, not just
// the area behind the toast.

import * as DeckyUI from '@decky/ui';

type Filter = (e: any) => boolean;

// Steam clients built with webpack expose these objects as module exports.
// The ESModule client (December 2026) keeps them as top-level variables of a
// module scope instead, which newer Decky builds search with findVar. Try the
// export lookup first, then the scope lookup when the loader offers it.
function findSteamObject(filter: Filter): any {
  const ui = DeckyUI as any;
  try {
    const hit = ui.findModuleExport?.(filter);
    if (hit) return hit;
  } catch (e) {
    console.debug('[midnight-glass-overlay] export lookup failed', e);
  }
  try {
    return ui.findVar?.(filter);
  } catch (e) {
    console.debug('[midnight-glass-overlay] scope lookup failed', e);
  }
  return undefined;
}

interface BlurParams {
  mode: number;
  radius?: number;
  fade_duration_ms?: number;
}

interface GamescopeService {
  SetBlurParams(params: BlurParams): Promise<unknown>;
}

interface BlurStore {
  m_nBlurRefCount: number;
  m_bForceSuppressBlur: boolean;
  ApplyBlurState(): void;
}

const BLUR_MODE_OFF = 0;
const BLUR_MODE_BEHIND_STEAM = 1;
const FADE_MS = 300;
// What Steam's own store sends when it wants blur.
const STEAM_RADIUS = 32;
const MENU_POLL_MS = 250;
// The plugin can load before Steam has evaluated the modules that hold the blur
// objects, so a failed lookup is retried for a while before giving up.
const LOOKUP_RETRY_MS = 1000;
const LOOKUP_ATTEMPTS = 30;

// Steam's window composition modes (main window): 0 Hidden, 1 Notification,
// 2 Overlay, 3 Opaque, 4 OverlayKeyboard. Anything above Hidden means Steam is
// drawing over the game; Notification is a toast, which should get the blur too.
const COMPOSITION_HIDDEN = 0;
const COMPOSITION_NOTIFICATION = 1;

type OverGame = 'none' | 'toast' | 'menu';

function steamOverGame(): OverGame {
  try {
    const store = (window as any).SteamUIStore?.m_WindowStore?.MainWindowInstance?.m_CompositionStateStore;
    const mode = store?.m_eLastPushedToWebHelperCompositionState?.eCompositionMode;
    if (typeof mode !== 'number') return 'menu';
    if (mode === COMPOSITION_HIDDEN) return 'none';
    return mode === COMPOSITION_NOTIFICATION ? 'toast' : 'menu';
  } catch {
    return 'menu';
  }
}

const isGamescopeService = (e: any): e is GamescopeService =>
  !!e && typeof e.SetBlurParams === 'function' && typeof e.GetState === 'function';

const isBlurStore = (e: any): e is BlurStore =>
  !!e &&
  typeof e.ApplyBlurState === 'function' &&
  typeof e.SetBlurEnabled === 'function' &&
  'm_nBlurRefCount' in e;

export class GameBlur {
  private service?: GamescopeService;
  private store?: BlurStore;
  private enabled = false;
  private radius = 20;
  private whilePlaying = true;
  private toastRadius = 8;
  private over: OverGame = 'menu';
  private poll?: ReturnType<typeof setInterval>;
  private retry?: ReturnType<typeof setTimeout>;
  private disposed = false;

  /** Hooks Steam's blur, retrying for a while if its objects are not there yet. */
  init() {
    this.tryInit(1);
  }

  private tryInit(attempt: number) {
    this.retry = undefined;
    if (this.disposed) return;
    if (this.hook()) {
      if (attempt > 1) console.info('[midnight-glass-overlay] gamescope blur found on attempt', attempt);
      this.reapply();
      return;
    }
    if (attempt < LOOKUP_ATTEMPTS) {
      this.retry = setTimeout(() => this.tryInit(attempt + 1), LOOKUP_RETRY_MS);
      return;
    }
    console.warn('[midnight-glass-overlay] gamescope blur not available', {
      service: !!this.service,
      store: !!this.store,
    });
  }

  /** Finds Steam's gamescope service and blur store and patches the store. */
  private hook(): boolean {
    try {
      this.service = findSteamObject(isGamescopeService) as GamescopeService | undefined;
      this.store = findSteamObject(isBlurStore) as BlurStore | undefined;
    } catch (e) {
      console.error('[midnight-glass-overlay] module lookup failed', e);
    }
    if (!this.service || !this.store) {
      this.store = undefined;
      return false;
    }

    const service = this.service;
    const original = Object.getPrototypeOf(this.store).ApplyBlurState as () => void;
    const self = this;
    this.store.ApplyBlurState = function (this: BlurStore) {
      if (!self.enabled) return original.call(this);
      if (this.m_nBlurRefCount > 0) {
        if (!this.m_bForceSuppressBlur) return original.call(this);
        // Steam wants its blur but suppresses it on an external display.
        void service.SetBlurParams({
          mode: BLUR_MODE_BEHIND_STEAM,
          radius: STEAM_RADIUS,
          fade_duration_ms: FADE_MS,
        });
        return;
      }
      const toast = self.over === 'toast';
      const radius = toast ? self.toastRadius : self.radius;
      const wanted = radius > 0 && (self.whilePlaying || self.over !== 'none');
      if (!wanted) return original.call(this);
      void service.SetBlurParams({
        mode: BLUR_MODE_BEHIND_STEAM,
        radius,
        fade_duration_ms: FADE_MS,
      });
    };
    this.over = steamOverGame();
    this.poll = setInterval(() => {
      const over = steamOverGame();
      if (over !== this.over) {
        this.over = over;
        this.reapply();
      }
    }, MENU_POLL_MS);
    return true;
  }

  get available(): boolean {
    return !!this.store;
  }

  update(enabled: boolean, radius: number, whilePlaying: boolean, toastRadius: number) {
    this.enabled = enabled;
    this.radius = radius;
    this.whilePlaying = whilePlaying;
    this.toastRadius = toastRadius;
    this.reapply();
  }

  dispose() {
    this.disposed = true;
    if (this.retry) clearTimeout(this.retry);
    this.retry = undefined;
    if (this.poll) clearInterval(this.poll);
    this.poll = undefined;
    if (!this.store) return;
    // Drop the instance override so the prototype method is used again.
    delete (this.store as Partial<BlurStore>).ApplyBlurState;
    this.enabled = false;
    this.reapply();
    this.store = undefined;
    this.service = undefined;
  }

  private reapply() {
    try {
      this.store?.ApplyBlurState();
    } catch (e) {
      console.error('[midnight-glass-overlay] failed to apply blur', e);
      void this.service?.SetBlurParams({ mode: BLUR_MODE_OFF });
    }
  }
}

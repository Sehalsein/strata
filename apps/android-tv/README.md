# Strata for Android TV

The Strata app for Android TV and Google TV (Android 8 or later), in Kotlin, with Compose for TV and Media3's ExoPlayer. It does what the Apple TV app does at its core, with the same server API (`/api/v2`, server 0.2.0 or later) and the same rules for playing.

This is a first version. It hasn't been run on a TV yet: see [What's tested](#whats-tested).

## Put it on a TV

1. Build it (JDK 21 and the Android SDK, with `ANDROID_HOME` set), or download `strata-android-tv` from a run of the "Android TV CI" workflow:

   ```sh
   cd apps/android-tv
   ./gradlew :app:assembleDebug
   ```

2. On the TV, open Settings › System › About and press OK on the build number seven times. Then, in Developer options, turn on USB debugging (on some TVs, Network or Wireless debugging). The TV's address is under Settings › Network.
3. From a computer on the same network ([platform-tools](https://developer.android.com/tools/releases/platform-tools) has `adb`):

   ```sh
   adb connect 192.168.1.50            # the TV's address; accept the prompt on the TV
   adb install -r app/build/outputs/apk/debug/app-debug.apk
   ```

Strata is then among the TV's apps. A debug build is signed with the key of the computer that built it, so one from another computer (or CI) needs `adb uninstall com.sehalsein.strata.tv` first.

## What it does

- **Connects** to servers it finds on the network (`_strata._tcp`), or by address; port 8420 is added for you.
- **Signs in** with a code approved on a phone, a password, or, on a home server's own network, by picking who you are. Keeps several profiles, asks for a profile's PIN, and picks a household.
- **Browses** Home (with Continue Watching), Movies, Shows, Anime, Search, My List, movie and show pages, people, and full rails.
- **Plays** direct links, the server's files and its HLS, from where you left off. Audio and subtitle tracks (in the file, beside it, or from an add-on), Skip Intro, Up Next, another copy when one won't play, fresh links for expired ones, and Choose Source with the server's filters.

### The remote

| | Library | Watching |
|---|---|---|
| OK | opens or plays | pauses, and shows the controls |
| Press and hold OK | options for a Continue Watching card or an episode; removes a profile in "Who's watching?" | |
| Left, right | moves; left from the first card opens the sidebar | skips 10 seconds, further the longer it's held |
| Up, down | moves | shows the controls |
| Back | closes the page; on a tab, goes to the sidebar, then Home, then out | closes the controls, then the player |

## How it plays

Each play sends what this device can do (`DeviceCapabilities`): its hardware video decoders and the tallest picture they take, its audio decoders and the sound its HDMI output passes through, its display's HDR formats, and Dolby Vision profiles when the display shows Dolby Vision.

- ExoPlayer reads MP4, MKV, WebM and TS itself, so most files play as they are.
- **DTS and TrueHD** play when a receiver or soundbar takes them. Otherwise the app plays another track in the same language that the TV can decode. With none, the server converts the sound of a file on its own disk; a linked file is passed over for another copy. (FFmpeg decoders for ExoPlayer would play them, but the published builds are GPL and this repo is MIT.)
- A file on the server's disk that won't play is asked for again repackaged, then converted.
- **Dolby Vision profile 7** (UHD Blu-ray) plays its HDR10 base layer.

## Code layout

| Folder | What's in it |
|---|---|
| `core` | Plain Kotlin, no Android: the API client and its kept answers, models, `ServerStore` (servers and sign-ins, moving between a server's addresses), `PlaybackEngine` and what it goes by (`SkipPlan`, `MediaTimeline`, `DeviceProfile`, `FileTracks`) |
| `app/…/player` | `ExoVideoPlayer` (the engine's player), `DeviceCapabilities` |
| `app/…/data` | Settings, tokens sealed with the Android Keystore, network discovery |
| `app/…/ui` | Theme (the Apple TV's colours and measures), components, screens, `watch/` (the player's controls) |

The sign-in code uses the client id the server gives TVs, `strata-apple-tv`: it's the only one it accepts, so no server change was needed.

## Tests

```sh
./gradlew :core:test                  # needs no Android SDK: add -PcoreOnly
./gradlew :app:testDebugUnitTest
```

They run on the JVM; no TV or emulator is needed. Set `STRATA_TEST_SERVER` to also run them against a server, such as [`apps/demo`](../demo/README.md) (`STRATA_TEST_LOGIN` and `STRATA_TEST_PASSWORD` default to the demo's):

```sh
STRATA_TEST_SERVER=localhost:8460 ./gradlew test
```

`STRATA_SCREENSHOTS=/some/folder` saves pictures of the screens as the tests go.

On a TV or an emulator, `smoke-test.sh` installs the debug build, signs in to `apps/demo` by remote keys, opens the player and saves pictures. It clears the app's data. CI runs it on an emulated TV.

```sh
STRATA_SERVER=192.168.1.10:8460 ./smoke-test.sh    # the demo server as the TV reaches it
```

### What's tested

- `core`: the models against the JSON fixtures the Apple apps use (which the server's contract test checks), the client, sign-ins, and the playback engine with a pretend player.
- `app`: the screens under Robolectric, driven only by a remote's key presses: focus, Back, every way of signing in, the player's controls. And ExoPlayer on real files over HTTP, among them HLS made with the server's own ffmpeg arguments.
- An Android TV 14 emulator without hardware acceleration: the debug build installed, started and drew the Connect screen. The emulator was too slow to go further, so signing in and playing haven't been seen on Android itself yet.
- **Not tested**: the smaller release build (built, never started), and anything on a real TV. That means decoding and what the picture looks like, 4K, HDR and Dolby Vision, sound through a receiver, network discovery, the on-screen keyboard, and how smoothly it runs.

## Next to the Apple TV app

It follows the Apple TV app's screens, colours and measures, on Android TV's own components (Compose for TV's navigation drawer, surfaces and icons, Media3's video, subtitles and session, `NsdManager`). What differs:

- Plain translucent buttons in place of Liquid Glass, and the TV's own typeface in place of SF Pro.
- Focus fills a button and rings artwork, without the Apple TV's tilt.
- The sidebar is Android's: a column of icons that opens as focus enters it, where the Apple TV has one button.
- "See All" is the last card of a rail; on the Apple TV the rail's title opens it.
- In the player, OK pauses and shows the controls; there's no Info card or episode list yet.

## Left for later

- Home's Coming Up rail, and the player's Info card and episode list
- Launcher channels (Continue Watching on the TV's home screen)
- Play Store listing, a release key and automatic updates
- Matching the TV's refresh rate to the film's
- Calendar, ratings, reminders, trailers, watch history, invitations and choosing a new password
- Adjusting subtitle timing, and translations (English only for now)
- Signing in from the phone app's nearby-TV scan (the code works)
- Downloads, and a phone app

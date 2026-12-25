import Foundation

/// What the player does on its own, kept on this device. The player reads the same keys
/// straight from `UserDefaults.standard`.
public enum PlaybackPreferences {
    public static let autoplayNextKey = "strata.autoplayNext"
    public static let autoSkipIntroKey = "strata.autoSkipIntro"
    public static let preferredAudioLanguageKey = "strata.preferredAudioLanguage"
    public static let preferredSubtitleLanguageKey = "strata.preferredSubtitleLanguage"

    /// Start the next episode when one ends. On unless turned off.
    public static var autoplayNext: Bool {
        get { UserDefaults.standard.object(forKey: autoplayNextKey) as? Bool ?? true }
        set { UserDefaults.standard.set(newValue, forKey: autoplayNextKey) }
    }

    /// Jump past an intro as it starts, without the Skip Intro button.
    public static var autoSkipIntro: Bool {
        get { UserDefaults.standard.bool(forKey: autoSkipIntroKey) }
        set { UserDefaults.standard.set(newValue, forKey: autoSkipIntroKey) }
    }

    /// An ISO 639-1 code ("en"); empty is the server's default.
    public static var preferredAudioLanguage: String {
        get { UserDefaults.standard.string(forKey: preferredAudioLanguageKey) ?? "" }
        set { UserDefaults.standard.set(newValue, forKey: preferredAudioLanguageKey) }
    }

    /// An ISO 639-1 code ("en"), turned on when a title has it; empty is the server's default.
    public static var preferredSubtitleLanguage: String {
        get { UserDefaults.standard.string(forKey: preferredSubtitleLanguageKey) ?? "" }
        set { UserDefaults.standard.set(newValue, forKey: preferredSubtitleLanguageKey) }
    }

    /// Languages offered in Settings, as codes.
    static let languages = ["en", "es", "fr", "de", "it", "pt", "ja", "ko", "zh", "hi", "ar", "ru"]

    static func name(of code: String) -> String {
        Locale.current.localizedString(forLanguageCode: code)?.capitalized ?? code
    }
}

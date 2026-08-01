import UIKit
import Capacitor

class SceneDelegate: UIResponder, UIWindowSceneDelegate {

    var window: UIWindow?

    func scene(
        _ scene: UIScene,
        willConnectTo session: UISceneSession,
        options connectionOptions: UIScene.ConnectionOptions
    ) {
        guard let windowScene = scene as? UIWindowScene else { return }

        // TN3187 migration: the scene owns the window now (AppDelegate no
        // longer does). CAPBridgeViewController is created in code instead of
        // being loaded from a storyboard, so the scene manifest needs no
        // UISceneStoryboardFile.
        let window = UIWindow(windowScene: windowScene)
        window.rootViewController = CAPBridgeViewController()
        window.makeKeyAndVisible()
        self.window = window
    }

    // Custom-scheme deep links (e.g. solander://callback OAuth) — in a
    // scene-based app UIKit routes these to the scene delegate, not to
    // AppDelegate.application(_:open:). Forward to the same Capacitor proxy
    // so token capture / App API tracking keep working.
    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        for context in URLContexts {
            _ = ApplicationDelegateProxy.shared.application(
                UIApplication.shared,
                open: context.url,
                options: [:]
            )
        }
    }

    // Universal links / user activities.
    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        _ = ApplicationDelegateProxy.shared.application(
            UIApplication.shared,
            continue: userActivity,
            restorationHandler: { _ in }
        )
    }
}
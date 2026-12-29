import SwiftUI

@main
struct VenoraTuningApp: App {
    var body: some Scene {
        WindowGroup {
            WebView()
                .ignoresSafeArea()
                .preferredColorScheme(.dark)
                .background(Color(red: 0.027, green: 0.035, blue: 0.051))
        }
    }
}

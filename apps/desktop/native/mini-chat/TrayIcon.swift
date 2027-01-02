import AppKit
import SwiftUI

/// What the status item shows while the panel is away: an unread bot's portrait, or the mark.
/// The portrait's flight starts and ends on the same image.
@MainActor @Observable
final class TrayIcon {
  struct Face {
    let bot: Bot
    let image: NSImage
  }

  private(set) var face: Face?
  // A new image would jump while the panel is drawing this one. Keep it until a
  // portrait covers the status item or the panel is gone.
  @ObservationIgnored var panelVisible = false { didSet { settle() } }
  @ObservationIgnored var portraitCovers = false { didSet { settle() } }
  @ObservationIgnored private let onChange: (CGImage?) -> Void
  @ObservationIgnored private var requested: Bot?
  @ObservationIgnored private var next: Face?
  @ObservationIgnored private var loading: Task<Void, Never>?

  init(onChange: @escaping (CGImage?) -> Void) { self.onChange = onChange }

  func show(_ bot: Bot?) {
    guard !Self.match(requested, bot) else { return }
    requested = bot
    loading?.cancel()
    loading = Task {
      var loaded: Face?
      if let bot, let image = await Portrait.load(bot) { loaded = Face(bot: bot, image: image) }
      guard !Task.isCancelled else { return }
      next = loaded
      settle()
    }
  }

  private func settle() {
    guard !panelVisible || portraitCovers, !Self.match(face?.bot, next?.bot) else { return }
    face = next
    onChange(next.flatMap(Self.render))
  }

  private static func match(_ a: Bot?, _ b: Bot?) -> Bool { a?.id == b?.id && a?.icon == b?.icon }

  private static func render(_ face: Face) -> CGImage? {
    let dark = NSApp.effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
    let renderer = ImageRenderer(
      content: FaceImage(face: face).environment(\.colorScheme, dark ? .dark : .light))
    renderer.scale = 2
    return renderer.cgImage
  }
}

private struct FaceImage: View {
  let face: TrayIcon.Face

  var body: some View {
    Portrait(bot: face.bot, image: face.image)
      .scaleEffect(MenuFlight.traySize / 40)
      .frame(width: MenuFlight.traySize, height: MenuFlight.traySize)
  }
}

struct TrayImage: View {
  @Environment(TrayIcon.self) private var icon

  var body: some View {
    if let face = icon.face { FaceImage(face: face) } else { MenuMark().modifier(MenuBarTint()) }
  }
}

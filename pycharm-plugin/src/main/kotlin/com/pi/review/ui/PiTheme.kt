package com.pi.review.ui

import com.intellij.openapi.editor.DefaultLanguageHighlighterColors
import com.intellij.openapi.editor.colors.EditorColorsManager
import com.intellij.openapi.editor.colors.TextAttributesKey
import com.intellij.ui.JBColor
import com.intellij.util.ui.JBUI
import com.intellij.util.ui.UIUtil
import com.pi.review.service.PiSettings
import java.awt.Color

/**
 * 把 IDE 当前的界面主题和编辑器配色翻译成 CSS 变量。
 *
 * 这样浅色/深色、换主题、改编辑器字体，对话区都自动跟着变——
 * 不需要在插件里维护第二套配色，也不会出现「深色 IDE 里白底聊天框」。
 */
internal object PiTheme {

    fun variables(): Map<String, String> {
        val scheme = EditorColorsManager.getInstance().globalScheme
        val bg = opaque(UIUtil.getPanelBackground())
        val fg = opaque(UIUtil.getLabelForeground())
        val muted = opaque(UIUtil.getContextHelpForeground())
        val editorBg = opaque(scheme.defaultBackground)
        val accent = opaque(JBUI.CurrentTheme.Focus.focusColor())
        val link = opaque(JBUI.CurrentTheme.Link.Foreground.ENABLED)
        val scale = (PiSettings.get().state.fontScale.coerceIn(70, 180)) / 100.0
        val uiFont = UIUtil.getLabelFont()

        return mapOf(
            "--pi-bg" to hex(bg),
            "--pi-fg" to hex(fg),
            "--pi-muted" to hex(muted),
            "--pi-border" to hex(mix(fg, bg, 0.18)),
            "--pi-hover" to hex(mix(fg, bg, 0.07)),
            "--pi-accent" to hex(accent),
            "--pi-link" to hex(link),
            "--pi-user-bg" to hex(mix(accent, bg, 0.10)),
            "--pi-tool-bg" to hex(mix(fg, bg, 0.04)),
            "--pi-code-bg" to hex(if (contrast(editorBg, bg) < 0.02) mix(fg, bg, 0.06) else editorBg),
            "--pi-scroll" to hex(mix(fg, bg, 0.26)),
            "--pi-scroll-hover" to hex(mix(fg, bg, 0.42)),
            "--pi-ok" to hex(opaque(JBColor(Color(0x3A, 0x91, 0x4A), Color(0x57, 0xA6, 0x4A)))),
            "--pi-warn" to hex(opaque(JBColor(Color(0xB0, 0x76, 0x00), Color(0xD6, 0xAE, 0x51)))),
            "--pi-err" to hex(opaque(JBColor(Color(0xC7, 0x22, 0x2E), Color(0xE0, 0x6C, 0x75)))),
            "--pi-warn-bg" to hex(mix(opaque(JBColor(Color(0xB0, 0x76, 0x00), Color(0xD6, 0xAE, 0x51))), bg, 0.14)),
            "--pi-err-bg" to hex(mix(opaque(JBColor(Color(0xC7, 0x22, 0x2E), Color(0xE0, 0x6C, 0x75))), bg, 0.14)),
            "--pi-sx-key" to hex(syntax(DefaultLanguageHighlighterColors.KEYWORD, fg)),
            "--pi-sx-str" to hex(syntax(DefaultLanguageHighlighterColors.STRING, fg)),
            "--pi-sx-num" to hex(syntax(DefaultLanguageHighlighterColors.NUMBER, fg)),
            "--pi-sx-cmt" to hex(syntax(DefaultLanguageHighlighterColors.LINE_COMMENT, muted)),
            "--pi-sx-fn" to hex(syntax(DefaultLanguageHighlighterColors.FUNCTION_DECLARATION, fg)),
            "--pi-font" to cssFontStack(uiFont.family),
            "--pi-mono" to cssFontStack(scheme.editorFontName),
            "--pi-font-size" to "${(uiFont.size * scale).toInt().coerceIn(10, 24)}px",
            "--pi-mono-size" to "${(scheme.editorFontSize * scale * 0.92).toInt().coerceIn(9, 22)}px",
        )
    }

    fun cssBlock(): String =
        variables().entries.joinToString("", prefix = ":root{", postfix = "}") { "${it.key}:${it.value};" }

    private fun syntax(key: TextAttributesKey, fallback: Color): Color {
        val scheme = EditorColorsManager.getInstance().globalScheme
        return opaque(scheme.getAttributes(key)?.foregroundColor ?: fallback)
    }

    private fun cssFontStack(family: String?): String {
        val name = family?.takeIf { it.isNotBlank() } ?: "sans-serif"
        return "\"$name\", -apple-system, \"Segoe UI\", \"PingFang SC\", \"Microsoft YaHei\", system-ui, sans-serif"
    }

    /** JBColor 有可能带 alpha；页面上必须是不透明色，否则会透出浏览器默认白底。 */
    private fun opaque(color: Color): Color =
        if (color.alpha == 255) color else Color(color.red, color.green, color.blue)

    private fun mix(front: Color, back: Color, ratio: Double): Color {
        val r = ratio.coerceIn(0.0, 1.0)
        return Color(
            (front.red * r + back.red * (1 - r)).toInt().coerceIn(0, 255),
            (front.green * r + back.green * (1 - r)).toInt().coerceIn(0, 255),
            (front.blue * r + back.blue * (1 - r)).toInt().coerceIn(0, 255),
        )
    }

    private fun contrast(a: Color, b: Color): Double {
        val diff = kotlin.math.abs(a.red - b.red) + kotlin.math.abs(a.green - b.green) + kotlin.math.abs(a.blue - b.blue)
        return diff / 765.0
    }

    private fun hex(color: Color): String = String.format("#%02x%02x%02x", color.red, color.green, color.blue)
}

"""Design tokens and the Qt stylesheet for the native workspace.

The palette keeps Nexi's graphite-and-mint identity while the layout follows
the density of a desktop launcher: thin hairlines, 8-10 px radii, one accent
element per view (the Play button, the active tab and the selected row).
"""

from PySide6.QtGui import QColor, QFont, QFontDatabase, QPalette
from PySide6.QtWidgets import QApplication

# Surfaces, darkest first.
BG = "#0e1113"
SURFACE = "#14181b"
SURFACE_RAISED = "#191e22"
ROW = "#171c1f"
ROW_HOVER = "#1d2327"
ROW_ACTIVE = "#212a2e"
BORDER = "#242b30"
BORDER_STRONG = "#303a40"

# Type.
TEXT = "#e8edee"
TEXT_DIM = "#8d9aa1"
TEXT_FAINT = "#6b787f"

# The single accent: mint from the brand, with a deep ink for text on it.
ACCENT = "#6ee7b7"
ACCENT_HOVER = "#8bf0c8"
ACCENT_PRESSED = "#55d3a3"
ACCENT_INK = "#07130f"
ACCENT_SOFT = "#16322a"

DANGER = "#f87171"
DANGER_SOFT = "#2a1719"

TEXT_FAMILIES = ("Segoe UI Variable Text", "Segoe UI", "Inter", "Arial")
DISPLAY_FAMILIES = ("Segoe UI Variable Display", "Segoe UI Semibold",
                    "Segoe UI", "Inter", "Arial")

_TOKENS = {
    "bg": BG,
    "surface": SURFACE,
    "surface_raised": SURFACE_RAISED,
    "row": ROW,
    "row_hover": ROW_HOVER,
    "row_active": ROW_ACTIVE,
    "border": BORDER,
    "border_strong": BORDER_STRONG,
    "text": TEXT,
    "text_dim": TEXT_DIM,
    "text_faint": TEXT_FAINT,
    "accent": ACCENT,
    "accent_hover": ACCENT_HOVER,
    "accent_pressed": ACCENT_PRESSED,
    "accent_ink": ACCENT_INK,
    "accent_soft": ACCENT_SOFT,
    "danger": DANGER,
    "danger_soft": DANGER_SOFT,
}

_QSS = """
QWidget {
    color: %(text)s;
    font-size: 10pt;
}
QMainWindow, #workspace {
    background: %(bg)s;
}
QToolTip {
    background: %(surface_raised)s;
    color: %(text)s;
    border: 1px solid %(border_strong)s;
    padding: 5px 8px;
}

/* ---- menus ---------------------------------------------------------- */
QMenuBar {
    background: %(surface)s;
    border-bottom: 1px solid %(border)s;
    padding: 3px 8px;
}
QMenuBar::item {
    background: transparent;
    color: %(text_dim)s;
    padding: 5px 10px;
    border-radius: 5px;
}
QMenuBar::item:selected {
    background: %(row_hover)s;
    color: %(text)s;
}
QMenu {
    background: %(surface_raised)s;
    border: 1px solid %(border_strong)s;
    padding: 5px;
}
QMenu::item {
    padding: 6px 26px 6px 14px;
    border-radius: 5px;
    color: %(text)s;
}
QMenu::item:selected {
    background: %(row_active)s;
}
QMenu::separator {
    height: 1px;
    background: %(border)s;
    margin: 5px 8px;
}

/* ---- instances sidebar ---------------------------------------------- */
#sidebar {
    background: %(surface)s;
    border-right: 1px solid %(border)s;
}
#paneTitle {
    font-size: 13pt;
    font-weight: 600;
    color: %(text)s;
}
#paneCount {
    color: %(text_faint)s;
    font-size: 9pt;
}
#paneHint {
    color: %(text_faint)s;
    font-size: 9pt;
}
#search {
    background: %(row)s;
    border: 1px solid %(border)s;
    border-radius: 7px;
    padding: 6px 9px;
    selection-background-color: %(accent)s;
    selection-color: %(accent_ink)s;
}
#search:focus {
    border-color: %(border_strong)s;
    background: %(row_hover)s;
}
#instances {
    background: transparent;
    border: none;
    outline: 0;
}
#instances::item {
    background: transparent;
    border: none;
}

/* ---- instance header ------------------------------------------------ */
#instanceHeader {
    background: %(surface)s;
    border-bottom: 1px solid %(border)s;
}
#instanceName {
    font-size: 16pt;
    font-weight: 600;
}
#instanceMeta {
    color: %(text_dim)s;
    font-size: 9pt;
}

/* ---- tabs ----------------------------------------------------------- */
QTabWidget::pane {
    border: none;
    background: transparent;
    top: -1px;
}
QTabWidget::tab-bar {
    left: 20px;
}
QTabBar {
    background: transparent;
}
QTabBar::tab {
    background: transparent;
    color: %(text_dim)s;
    border: none;
    border-bottom: 2px solid transparent;
    padding: 10px 12px 8px 12px;
    margin-right: 2px;
}
QTabBar::tab:hover {
    color: %(text)s;
}
QTabBar::tab:selected {
    color: %(text)s;
    border-bottom: 2px solid %(accent)s;
}

/* ---- buttons -------------------------------------------------------- */
QPushButton {
    background: transparent;
    border: 1px solid %(border_strong)s;
    border-radius: 7px;
    color: %(text)s;
    padding: 6px 13px;
}
QPushButton:hover {
    background: %(row_hover)s;
    border-color: %(text_faint)s;
}
QPushButton:pressed {
    background: %(row_active)s;
}
QPushButton#primary {
    background: %(accent)s;
    border: 1px solid %(accent)s;
    color: %(accent_ink)s;
    font-weight: 600;
    padding: 7px 20px;
}
QPushButton#primary:hover {
    background: %(accent_hover)s;
    border-color: %(accent_hover)s;
}
QPushButton#primary:pressed {
    background: %(accent_pressed)s;
    border-color: %(accent_pressed)s;
}
QPushButton#flat {
    background: transparent;
    border: none;
    color: %(text_dim)s;
    padding: 5px 9px;
    border-radius: 6px;
}
QPushButton#flat:hover {
    background: %(row_hover)s;
    color: %(text)s;
}
QPushButton#account {
    background: %(row)s;
    border: 1px solid %(border)s;
    border-radius: 7px;
    color: %(text)s;
    padding: 4px 10px;
    margin: 3px 8px 3px 0;
}
QPushButton#account:hover {
    background: %(row_hover)s;
    border-color: %(border_strong)s;
}

/* ---- cards ---------------------------------------------------------- */
#card {
    background: %(surface)s;
    border: 1px solid %(border)s;
    border-radius: 10px;
}
#cardTitle {
    font-size: 11pt;
    font-weight: 600;
}
#cardText {
    color: %(text_dim)s;
    font-size: 9pt;
}
#factKey {
    color: %(text_faint)s;
    font-size: 9pt;
}
#factValue {
    color: %(text)s;
    font-size: 10pt;
}
#emptyTitle {
    font-size: 15pt;
    font-weight: 600;
}
#emptyText {
    color: %(text_dim)s;
    font-size: 10pt;
}

/* ---- status bar ----------------------------------------------------- */
QStatusBar {
    background: %(surface)s;
    border-top: 1px solid %(border)s;
    color: %(text_faint)s;
    font-size: 9pt;
}
QStatusBar::item {
    border: none;
}
QStatusBar QLabel {
    color: %(text_faint)s;
    font-size: 9pt;
}

/* ---- inputs --------------------------------------------------------- */
QDialog {
    background: %(bg)s;
}
QLineEdit, QComboBox, QSpinBox, QPlainTextEdit {
    background: %(row)s;
    border: 1px solid %(border)s;
    border-radius: 7px;
    padding: 6px 9px;
    color: %(text)s;
    selection-background-color: %(accent)s;
    selection-color: %(accent_ink)s;
}
QLineEdit:focus, QComboBox:focus, QSpinBox:focus, QPlainTextEdit:focus {
    border-color: %(border_strong)s;
    background: %(row_hover)s;
}
QLineEdit:read-only, QPlainTextEdit:read-only {
    color: %(text_dim)s;
}
QComboBox::drop-down {
    border: none;
    width: 22px;
}
QComboBox QAbstractItemView {
    background: %(surface_raised)s;
    border: 1px solid %(border_strong)s;
    selection-background-color: %(row_active)s;
    selection-color: %(text)s;
    outline: 0;
    padding: 4px;
}
QSpinBox::up-button, QSpinBox::down-button {
    width: 18px;
    border: none;
    background: transparent;
}
QPlainTextEdit#logView {
    background: %(surface)s;
    border: 1px solid %(border)s;
    border-radius: 10px;
    padding: 10px 12px;
}
QCheckBox {
    color: %(text_dim)s;
}
QCheckBox::indicator {
    width: 15px;
    height: 15px;
    border-radius: 4px;
    border: 1px solid %(border_strong)s;
    background: %(row)s;
}
QCheckBox::indicator:checked {
    background: %(accent)s;
    border-color: %(accent)s;
}
QProgressBar {
    background: %(row)s;
    border: none;
    border-radius: 4px;
    max-height: 6px;
    min-height: 6px;
    text-align: center;
    color: transparent;
}
QProgressBar::chunk {
    background: %(accent)s;
    border-radius: 4px;
}
QLabel#fieldLabel {
    color: %(text_faint)s;
    font-size: 9pt;
}
QLabel#muted {
    color: %(text_dim)s;
    font-size: 9pt;
}
QLabel#errorText {
    color: %(danger)s;
    font-size: 9pt;
}

/* ---- content lists -------------------------------------------------- */
QListWidget#content {
    background: %(surface)s;
    border: 1px solid %(border)s;
    border-radius: 10px;
    outline: 0;
    padding: 4px;
}
QListWidget#content::item {
    color: %(text)s;
    padding: 8px 8px;
    border-radius: 6px;
}
QListWidget#content::item:hover {
    background: %(row_hover)s;
}
QListWidget#content::item:selected {
    background: %(row_active)s;
    color: %(text)s;
}
QListWidget#content::indicator {
    width: 15px;
    height: 15px;
    border-radius: 4px;
    border: 1px solid %(border_strong)s;
    background: %(row)s;
}
QListWidget#content::indicator:checked {
    background: %(accent)s;
    border-color: %(accent)s;
}
QListWidget#shots {
    background: transparent;
    border: none;
    outline: 0;
}
QListWidget#shots::item {
    color: %(text_dim)s;
    border-radius: 8px;
    padding: 4px;
}
QListWidget#shots::item:hover {
    background: %(row_hover)s;
    color: %(text)s;
}
QListWidget#shots::item:selected {
    background: %(row_active)s;
    color: %(text)s;
}

/* ---- run controls --------------------------------------------------- */
QPushButton#stop {
    background: transparent;
    border: 1px solid %(danger)s;
    color: %(danger)s;
    font-weight: 600;
    padding: 7px 20px;
}
QPushButton#stop:hover {
    background: %(danger_soft)s;
    color: #fca5a5;
}
QPushButton#stop:pressed {
    background: #3a1d20;
}

/* ---- scrollbars ----------------------------------------------------- */
QScrollArea {
    border: none;
    background: transparent;
}
QScrollArea > QWidget > QWidget {
    background: transparent;
}
QScrollBar:vertical {
    background: transparent;
    width: 10px;
    margin: 2px 2px 2px 0;
}
QScrollBar::handle:vertical {
    background: %(border_strong)s;
    border-radius: 5px;
    min-height: 28px;
}
QScrollBar::handle:vertical:hover {
    background: %(text_faint)s;
}
QScrollBar::add-line:vertical, QScrollBar::sub-line:vertical {
    height: 0;
}
QScrollBar::add-page:vertical, QScrollBar::sub-page:vertical {
    background: transparent;
}
"""


def _family(candidates) -> str:
    """First installed family from *candidates* (needs a QApplication)."""
    installed = set(QFontDatabase.families())
    for name in candidates:
        if name in installed:
            return name
    return "Segoe UI"


def apply_theme(app: QApplication) -> None:
    """Apply the Fusion base, the dark palette and the stylesheet."""
    text_family = _family(TEXT_FAMILIES)
    display_family = _family(DISPLAY_FAMILIES)

    app.setStyle("Fusion")
    palette = QPalette()
    palette.setColor(QPalette.Window, QColor(BG))
    palette.setColor(QPalette.WindowText, QColor(TEXT))
    palette.setColor(QPalette.Base, QColor(SURFACE))
    palette.setColor(QPalette.AlternateBase, QColor(SURFACE_RAISED))
    palette.setColor(QPalette.Text, QColor(TEXT))
    palette.setColor(QPalette.Button, QColor(SURFACE_RAISED))
    palette.setColor(QPalette.ButtonText, QColor(TEXT))
    palette.setColor(QPalette.Highlight, QColor(ACCENT))
    palette.setColor(QPalette.HighlightedText, QColor(ACCENT_INK))
    palette.setColor(QPalette.ToolTipBase, QColor(SURFACE_RAISED))
    palette.setColor(QPalette.ToolTipText, QColor(TEXT))
    palette.setColor(QPalette.PlaceholderText, QColor(TEXT_FAINT))
    palette.setColor(QPalette.Link, QColor(ACCENT))
    palette.setColor(QPalette.Light, QColor(BORDER_STRONG))
    palette.setColor(QPalette.Midlight, QColor(BORDER))
    palette.setColor(QPalette.Dark, QColor(BG))
    palette.setColor(QPalette.Mid, QColor(BORDER))
    palette.setColor(QPalette.Shadow, QColor("#000000"))
    for role in (QPalette.WindowText, QPalette.Text, QPalette.ButtonText):
        palette.setColor(QPalette.Disabled, role, QColor(TEXT_FAINT))
    app.setPalette(palette)

    font = QFont(text_family, 10)
    font.setHintingPreference(QFont.PreferFullHinting)
    app.setFont(font)
    app.setStyleSheet(_QSS % _TOKENS)
    app.setProperty("displayFamily", display_family)

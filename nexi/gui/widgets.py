"""Widgets shared by the native workspace: the instance rail and cards."""

from __future__ import annotations

from PySide6.QtCore import QRectF, QSize, Qt
from PySide6.QtGui import (QColor, QFont, QFontMetrics, QPainter, QPainterPath,
                           QPen, QPixmap)
from PySide6.QtWidgets import (QAbstractItemView, QFrame, QHBoxLayout, QLabel,
                               QListWidget, QListWidgetItem, QPushButton,
                               QSizePolicy, QStyle, QStyledItemDelegate,
                               QVBoxLayout, QWidget)

from . import theme

_PIXMAP_CACHE: dict[bytes, QPixmap] = {}


def pixmap_for(data: bytes) -> QPixmap | None:
    """Decode profile icon bytes once and keep the pixmap around."""
    if not data:
        return None
    cached = _PIXMAP_CACHE.get(data)
    if cached is not None:
        return cached
    candidate = QPixmap()
    if not candidate.loadFromData(data):
        return None
    _PIXMAP_CACHE[data] = candidate
    return candidate


class InstanceDelegate(QStyledItemDelegate):
    """One rail row: rounded icon, name, loader/version line, quiet accents."""

    ROW_HEIGHT = 58
    ICON = 34

    def sizeHint(self, option, index):  # noqa: N802 - Qt API
        return QSize(0, self.ROW_HEIGHT)

    def paint(self, painter, option, index):  # noqa: N802 - Qt API
        row = index.data(Qt.UserRole) or {}
        rect = QRectF(option.rect).adjusted(6, 3, -6, -3)
        selected = bool(option.state & QStyle.State_Selected)
        hovered = bool(option.state & QStyle.State_MouseOver)

        painter.save()
        painter.setRenderHint(QPainter.Antialiasing, True)

        if selected:
            painter.setPen(QPen(QColor(theme.BORDER_STRONG), 1))
            painter.setBrush(QColor(theme.ROW_ACTIVE))
            painter.drawRoundedRect(rect.adjusted(0.5, 0.5, -0.5, -0.5), 8, 8)
            painter.setPen(Qt.NoPen)
            painter.setBrush(QColor(theme.ACCENT))
            painter.drawRoundedRect(
                QRectF(rect.left() + 1, rect.top() + 11, 3,
                       rect.height() - 22), 1.5, 1.5)
        elif hovered:
            painter.setPen(Qt.NoPen)
            painter.setBrush(QColor(theme.ROW_HOVER))
            painter.drawRoundedRect(rect, 8, 8)

        icon_rect = QRectF(rect.left() + 12, rect.center().y() - self.ICON / 2,
                           self.ICON, self.ICON)
        painter.setPen(Qt.NoPen)
        painter.setBrush(QColor(theme.ACCENT_SOFT))
        painter.drawRoundedRect(icon_rect, 9, 9)

        pixmap = row.get("pixmap")
        if pixmap is not None and not pixmap.isNull():
            clip = QPainterPath()
            clip.addRoundedRect(icon_rect, 9, 9)
            painter.save()
            painter.setClipPath(clip)
            ratio = option.widget.devicePixelRatioF() if option.widget else 1.0
            target = QSize(max(1, int(self.ICON * ratio)),
                           max(1, int(self.ICON * ratio)))
            scaled = pixmap.scaled(target, Qt.KeepAspectRatio,
                                   Qt.SmoothTransformation)
            scaled.setDevicePixelRatio(ratio)
            painter.drawPixmap(
                icon_rect.center().x() - scaled.width() / ratio / 2,
                icon_rect.center().y() - scaled.height() / ratio / 2, scaled)
            painter.restore()
        else:
            letter_font = QFont(option.font)
            letter_font.setPointSizeF(option.font.pointSizeF() + 2)
            letter_font.setWeight(QFont.DemiBold)
            painter.setFont(letter_font)
            painter.setPen(QColor(theme.ACCENT))
            letter = str(row.get("name") or "?").strip()[:1].upper() or "?"
            painter.drawText(icon_rect, Qt.AlignCenter, letter)

        text_left = icon_rect.right() + 12
        text_width = rect.right() - text_left - 12

        name_font = QFont(option.font)
        name_font.setWeight(QFont.DemiBold)
        painter.setFont(name_font)
        painter.setPen(QColor(theme.TEXT))
        name = QFontMetrics(name_font).elidedText(
            str(row.get("name") or ""), Qt.ElideRight, int(text_width))
        painter.drawText(QRectF(text_left, rect.top() + 9, text_width, 20),
                         Qt.AlignLeft | Qt.AlignVCenter, name)

        sub_font = QFont(option.font)
        sub_font.setPointSizeF(max(7.5, option.font.pointSizeF() - 1.5))
        painter.setFont(sub_font)
        painter.setPen(QColor(theme.TEXT_DIM))
        subtitle = QFontMetrics(sub_font).elidedText(
            str(row.get("subtitle") or ""), Qt.ElideRight, int(text_width))
        painter.drawText(QRectF(text_left, rect.top() + 29, text_width, 18),
                         Qt.AlignLeft | Qt.AlignVCenter, subtitle)

        if row.get("running"):
            painter.setPen(Qt.NoPen)
            painter.setBrush(QColor(theme.ACCENT))
            painter.drawEllipse(
                QRectF(rect.right() - 14, rect.center().y() - 3, 6, 6))

        painter.restore()


class InstanceList(QListWidget):
    """The instance rail; rows carry the backend summary as user data."""

    def __init__(self, parent: QWidget | None = None):
        super().__init__(parent)
        self.setObjectName("instances")
        self.setItemDelegate(InstanceDelegate(self))
        self.setSelectionMode(QAbstractItemView.SingleSelection)
        self.setVerticalScrollMode(QAbstractItemView.ScrollPerPixel)
        self.setHorizontalScrollBarPolicy(Qt.ScrollBarAlwaysOff)
        self.setUniformItemSizes(True)
        self.setMouseTracking(True)
        self.viewport().setAttribute(Qt.WA_Hover, True)

    def set_rows(self, rows: list[dict]) -> None:
        blocker = self.blockSignals(True)
        self.clear()
        for row in rows:
            item = QListWidgetItem()
            item.setData(Qt.UserRole, row)
            item.setSizeHint(QSize(0, InstanceDelegate.ROW_HEIGHT))
            item.setToolTip(str(row.get("name") or ""))
            self.addItem(item)
        self.blockSignals(blocker)

    def apply_filter(self, text: str) -> int:
        """Hide rows that do not contain *text*; returns the visible count."""
        needle = str(text or "").strip().lower()
        visible = 0
        for index in range(self.count()):
            item = self.item(index)
            row = item.data(Qt.UserRole) or {}
            haystack = f"{row.get('name', '')} {row.get('subtitle', '')}".lower()
            match = not needle or needle in haystack
            item.setHidden(not match)
            visible += 1 if match else 0
        return visible

    def row_of(self, slug: str) -> int:
        for index in range(self.count()):
            row = self.item(index).data(Qt.UserRole) or {}
            if row.get("slug") == slug:
                return index
        return -1

    def current_data(self) -> dict:
        item = self.currentItem()
        return (item.data(Qt.UserRole) or {}) if item is not None else {}

    def select_slug(self, slug: str) -> None:
        index = self.row_of(slug)
        if index < 0:
            return
        blocker = self.blockSignals(True)
        self.setCurrentRow(index)
        self.blockSignals(blocker)
        self.scrollToItem(self.item(index))


class SectionCard(QFrame):
    """A panel with a title, a short body and one optional action."""

    def __init__(self, title: str, body: str = "", action: str = "",
                 on_action=None, parent: QWidget | None = None):
        super().__init__(parent)
        self.setObjectName("card")
        self.setSizePolicy(QSizePolicy.Preferred, QSizePolicy.Maximum)
        layout = QVBoxLayout(self)
        layout.setContentsMargins(18, 16, 18, 16)
        layout.setSpacing(6)

        heading = QLabel(title)
        heading.setObjectName("cardTitle")
        layout.addWidget(heading)

        if body:
            text = QLabel(body)
            text.setObjectName("cardText")
            text.setWordWrap(True)
            layout.addWidget(text)

        if action:
            row = QHBoxLayout()
            row.setContentsMargins(0, 6, 0, 0)
            button = QPushButton(action)
            button.setCursor(Qt.PointingHandCursor)
            if on_action is not None:
                button.clicked.connect(lambda _=False: on_action())
            row.addWidget(button)
            row.addStretch(1)
            layout.addLayout(row)


class EmptyState(QWidget):
    """Shown in the workspace while no instance is selected."""

    def __init__(self, title: str, body: str, action: str = "",
                 on_action=None, parent: QWidget | None = None):
        super().__init__(parent)
        layout = QVBoxLayout(self)
        layout.setContentsMargins(40, 40, 40, 40)
        layout.setSpacing(8)
        layout.addStretch(1)

        heading = QLabel(title)
        heading.setObjectName("emptyTitle")
        heading.setAlignment(Qt.AlignCenter)
        layout.addWidget(heading)

        text = QLabel(body)
        text.setObjectName("emptyText")
        text.setAlignment(Qt.AlignCenter)
        text.setWordWrap(True)
        layout.addWidget(text)

        if action:
            row = QHBoxLayout()
            row.addStretch(1)
            button = QPushButton(action)
            button.setObjectName("primary")
            button.setCursor(Qt.PointingHandCursor)
            if on_action is not None:
                button.clicked.connect(lambda _=False: on_action())
            row.addWidget(button)
            row.addStretch(1)
            layout.addSpacing(8)
            layout.addLayout(row)

        layout.addStretch(2)

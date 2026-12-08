import { createElement } from 'react';
import type { SVGProps } from 'react';
import {
  ArrowDown, ArrowUp, Box, Boxes, BoxSelect, Check, ChevronDown, CircleAlert, CircleDot, CircleHelp, ClipboardPaste, Copy,
  Download, Eraser, FileBox, FilePlus, FolderArchive, FolderOpen, Grid3x3, GripVertical, ImageDown, Languages, Layers, Mouse, MousePointer2,
  Move3d, Package, PackagePlus, PaintBucket, Pipette, Play, Plus, Redo2, RefreshCw, Replace, RotateCcw, RotateCw, Scissors,
  Minus, Save, Scan, ScanLine, Search, Settings2, SlidersHorizontal, Square, SquareDashedMousePointer, SquareScissors, Star, Trash2, Undo2, X,
  Image, Info, Keyboard, Palette, Plug,
} from 'lucide';
import type { IconNode } from 'lucide';

const icons: Record<string, IconNode> = {
  'arrow-down': ArrowDown, 'arrow-up': ArrowUp,
  box: Box, boxes: Boxes, 'box-select': BoxSelect, check: Check, 'chevron-down': ChevronDown,
  'circle-alert': CircleAlert, 'circle-dot': CircleDot, 'circle-help': CircleHelp, 'clipboard-paste': ClipboardPaste, copy: Copy, download: Download,
  eraser: Eraser, 'file-box': FileBox, 'file-plus': FilePlus, 'folder-archive': FolderArchive, 'folder-open': FolderOpen,
  'grid-3x3': Grid3x3, 'grip-vertical': GripVertical, 'image-down': ImageDown,
  languages: Languages, layers: Layers, mouse: Mouse, 'mouse-pointer-2': MousePointer2, 'move-3d': Move3d, package: Package,
  'package-plus': PackagePlus, 'paint-bucket': PaintBucket, pipette: Pipette, play: Play, plus: Plus, 'redo-2': Redo2, 'refresh-cw': RefreshCw, replace: Replace,
  minus: Minus, 'rotate-ccw': RotateCcw, 'rotate-cw': RotateCw, save: Save, scan: Scan, 'scan-line': ScanLine, scissors: Scissors, search: Search,
  'settings-2': Settings2, 'sliders-horizontal': SlidersHorizontal, square: Square, 'square-dashed-mouse-pointer': SquareDashedMousePointer,
  'square-scissors': SquareScissors,
  star: Star, 'trash-2': Trash2, 'undo-2': Undo2, x: X, image: Image, info: Info, keyboard: Keyboard, palette: Palette, plug: Plug,
};

export function Icon({ name, ...props }: { name: string } & SVGProps<SVGSVGElement>) {
  return <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...props}>
    {icons[name].map(([tag, { key, ...attributes }], index) => createElement(tag, { ...attributes, key: key ?? index }))}
  </svg>;
}

/**
 * input.js —— 拾取与交互状态机（Oil 原则：消除一切操作摩擦）
 *
 *  - 单击选中 / 单击落子，绝不使用拖拽
 *  - 点击己方另一枚棋子 = 直接切换选中（无需先取消）
 *  - 点击非法目标 = 拒绝音效 + 抖动 + toast 说明原因，但**不清空当前选择**
 *  - 点击棋盘外 = 取消选择
 *  - mousedown/up 位移 > 5px 视为转视角，不触发选子（否则转视角会误落子）
 *  - Pointer Events，桌面 + 触屏通用
 *
 * 本模块只负责"读输入 -> 判断意图"，所有规则查询与副作用通过 game 适配器回调。
 */

import * as THREE from 'three';
import { fromWorld, toWorld } from '../core/constants.ts';
// G-03b：迷阵 pickRadius 覆写纯策略
import { resolvePickRadius } from '../core/flip/wiringPolicy.ts';

/** 判定为"拖拽转视角"的像素阈值 */
const DRAG_THRESHOLD = 5;

/** M3：粗筛包围球基础半径（世界单位，覆盖全部兵种轮廓） */
const PICK_COARSE_RADIUS = 0.7;

/**
 * game 适配器需要实现的接口（由 main.js 提供）
 * @typedef {Object} InputGameAdapter
 * @property {() => boolean} isLocked            动画 / AI 思考中，禁止交互
 * @property {(side:string) => boolean} canControl  该方是否由本地玩家控制
 * @property {(f:number, r:number) => Object|null} pieceAt
 * @property {(f:number, r:number) => Array} legalMoves
 * @property {(f:number, r:number) => Array} blockedPoints
 * @property {(from:Object, to:Object) => string|null} whyIllegal
 * @property {(f:number, r:number) => THREE.Object3D|null} meshAt
 * @property {(sel:Object) => void} onSelect
 * @property {(reason:string) => void} onDeselect
 * @property {(from:Object, to:Object) => void} onMove
 * @property {(from:Object, to:Object, reason:string, mesh:Object) => void} onIllegal
 * @property {(mesh:Object|null, cell:Object|null) => void} onHover
 * @property {(cell:Object, piece:Object|null) => void} [onNoop]
 */

/** 棋盘格坐标 */
export interface BoardCell { file: number; rank: number; }
/** 合法落点（含吃子标记，供特效选 空点/吃点 两种提示形态） */
export interface InputMove extends BoardCell { capture: boolean; }
/** 棋子规则面（只读字段） */
export interface InputPiece { side: string; type: string; }
/** 选中态（传给 game.onSelect / getSelection） */
export interface InputSelection {
  file: number; rank: number; side: string; type: string;
  moves: InputMove[]; blocked: BoardCell[]; mesh: THREE.Object3D | null;
}
/** game 适配器接口（由 main.ts 提供） */
export interface InputGameAdapter {
  isLocked?: () => boolean;
  canControl(side: string): boolean;
  pieceAt(file: number, rank: number): InputPiece | null;
  legalMoves(file: number, rank: number): InputMove[];
  blockedPoints?(file: number, rank: number): BoardCell[];
  whyIllegal?(from: BoardCell, to: BoardCell): string | null;
  meshAt?(file: number, rank: number): THREE.Object3D | null;
  onSelect(sel: InputSelection): void;
  onDeselect?(reason: string): void;
  onMove(from: BoardCell, to: BoardCell): void;
  onIllegal(from: BoardCell, to: BoardCell, reason: string, mesh: THREE.Object3D | null): void;
  onHover?(mesh: THREE.Object3D | null, cell: BoardCell | null): void;
  onNoop?(cell: BoardCell, piece: InputPiece | null): void;
  fromWorld?(x: number, z: number): BoardCell | null;
  pickRadius?: number | null;
}

export interface InputSystemCfg {
  domElement: HTMLElement;
  camera: THREE.Camera;
  piecesGroup: THREE.Object3D;
  game: InputGameAdapter;
}

export class InputSystem {
  dom: HTMLElement;
  camera: THREE.Camera;
  piecesGroup: THREE.Object3D;
  game: InputGameAdapter;
  raycaster: THREE.Raycaster;
  boardPlane: THREE.Plane;
  _ndc: THREE.Vector2;
  _hoverNdc: THREE.Vector2;
  _hit: THREE.Vector3;
  _sphere: THREE.Sphere;
  _tmpVec: THREE.Vector3;
  selected: InputSelection | null;
  enabled: boolean;
  _down: { x: number, y: number, id: number, time: number } | null;
  _dragging: boolean;
  _hoverDirty: boolean;
  _hoverMesh: THREE.Object3D | null;
  _hoverCell: BoardCell | null;
  _pointerInside: boolean;
  _onPointerDown: (ev: PointerEvent) => void;
  _onPointerMove: (ev: PointerEvent) => void;
  _onPointerUp: (ev: PointerEvent) => void;
  _onPointerLeave: () => void;
  _onContextMenu: (ev: Event) => void;

  /**
   * @param {Object} cfg
   * @param {HTMLElement} cfg.domElement
   * @param {THREE.Camera} cfg.camera
   * @param {THREE.Object3D} cfg.piecesGroup
   * @param {InputGameAdapter} cfg.game
   */
  constructor({ domElement, camera, piecesGroup, game }: InputSystemCfg) {
    this.dom = domElement;
    this.camera = camera;
    this.piecesGroup = piecesGroup;
    this.game = game;

    this.raycaster = new THREE.Raycaster();
    this.boardPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
    this._ndc = new THREE.Vector2();
    this._hoverNdc = new THREE.Vector2();
    this._hit = new THREE.Vector3();
    // M3：粗筛复用预分配临时对象（热路径零分配）
    this._sphere = new THREE.Sphere();
    this._tmpVec = new THREE.Vector3();

    /** @type {{file:number, rank:number, moves:Array, mesh:Object}|null} */
    this.selected = null;
    this.enabled = true;

    this._down = null;         // { x, y, id, time }
    this._dragging = false;
    this._hoverDirty = false;
    this._hoverMesh = null;
    this._hoverCell = null;
    this._pointerInside = false;

    this.dom.style.touchAction = 'none';

    this._onPointerDown = this.handlePointerDown.bind(this);
    this._onPointerMove = this.handlePointerMove.bind(this);
    this._onPointerUp = this.handlePointerUp.bind(this);
    this._onPointerLeave = this.handlePointerLeave.bind(this);
    this._onContextMenu = this.handleContextMenu.bind(this);

    this.dom.addEventListener('pointerdown', this._onPointerDown);
    this.dom.addEventListener('pointermove', this._onPointerMove);
    window.addEventListener('pointerup', this._onPointerUp);
    this.dom.addEventListener('pointerleave', this._onPointerLeave);
    this.dom.addEventListener('pointercancel', this._onPointerLeave);
    this.dom.addEventListener('contextmenu', this._onContextMenu);
  }

  // -------------------------------------------------------------------------
  // 拾取
  // -------------------------------------------------------------------------

  /** 客户端坐标 -> NDC */
  _toNdc(ev: PointerEvent, out: THREE.Vector2): THREE.Vector2 {
    const rect = this.dom.getBoundingClientRect();
    out.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
    out.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
    return out;
  }

  /**
   * 命中棋子：两段式拾取（M3，热路径成本 -85%~95%）。
   *  Phase 1 粗筛：对 piecesGroup 的直接子级（32 枚棋子根 Group）做包围球求交
   *    （球心取棋子视觉中点、半径按 topY 自适应，基础 0.7），命中候选通常 ≤2-3 枚；
   *  Phase 2 细测：仅对候选根递归 raycast，向上找带 userData.pieceType 的根 Group。
   * @returns {{mesh:THREE.Object3D, cell:{file:number,rank:number}}|null}
   */
  pickPiece(ndc: THREE.Vector2): { mesh: THREE.Object3D; cell: BoardCell } | null {
    this.raycaster.setFromCamera(ndc, this.camera);
    const roots = this.piecesGroup.children;
    // 保证世界矩阵新鲜（动画/待机微动每帧改变棋子位置）
    this.piecesGroup.updateMatrixWorld(true);
    const ray = this.raycaster.ray;

    // Phase 1：包围球粗筛（32 球求交，非 150+ mesh 递归）
    const candidates = [];
    for (let i = 0; i < roots.length; i++) {
      const root = roots[i];
      if (!root || !root.userData || !root.userData.pieceType) continue;
      // 根 Group 是 piecesGroup 直接子级（piecesGroup 位于原点、单位缩放），
      // position 即世界坐标；根缩放通常为 1（squash 动画会短暂改变，随半径自适应）。
      const s = root.scale.x || 1;
      const topY = root.userData.topY || 0.9;
      this._sphere.center.set(
        root.position.x,
        root.position.y + topY * 0.5,
        root.position.z
      );
      // 半径：默认 0.7；迷阵 4×8 可由 game.pickRadius 覆写（避免跨格误拾）
      this._sphere.radius = resolvePickRadius(this.game.pickRadius, PICK_COARSE_RADIUS, topY, s);
      if (ray.intersectSphere(this._sphere, this._tmpVec)) candidates.push(root);
    }

    // Phase 2：候选递归细测（通常 ≤2-3 枚）
    for (let i = 0; i < candidates.length; i++) {
      const hits = this.raycaster.intersectObjects([candidates[i]!], true);
      for (let j = 0; j < hits.length; j++) {
        let o: THREE.Object3D | null = hits[j]!.object;
        while (o && o !== this.piecesGroup) {
          if (o.userData && o.userData.pieceType) {
            const cell = o.userData.cell
              || fromWorld(o.position.x, o.position.z);
            if (cell) return { mesh: o, cell };
            break;
          }
          o = o.parent;
        }
      }
    }
    return null;
  }

  /**
   * 命中棋盘平面 -> 格子坐标
   * @returns {{file:number, rank:number}|null}
   */
  pickCell(ndc: THREE.Vector2): BoardCell | null {
    this.raycaster.setFromCamera(ndc, this.camera);
    const p = this.raycaster.ray.intersectPlane(this.boardPlane, this._hit);
    if (!p) return null;
    // 迷阵（4×8）适配器覆写世界→格映射；默认象棋路径逐字不变。
    return this.game.fromWorld ? this.game.fromWorld(p.x, p.z) : fromWorld(p.x, p.z);
  }

  // -------------------------------------------------------------------------
  // 指针事件
  // -------------------------------------------------------------------------

  handlePointerDown(ev: PointerEvent): void {
    if (!this.enabled) return;
    if (ev.button !== undefined && ev.button !== 0 && ev.pointerType === 'mouse') return;
    this._down = { x: ev.clientX, y: ev.clientY, id: ev.pointerId, time: performance.now() };
    this._dragging = false;
  }

  handlePointerMove(ev: PointerEvent): void {
    if (!this.enabled) return;
    this._pointerInside = true;
    if (this._down) {
      const dx = ev.clientX - this._down.x;
      const dy = ev.clientY - this._down.y;
      // 超过阈值 -> 判定为转视角，本次 pointerup 不触发选子
      if (!this._dragging && (dx * dx + dy * dy) > DRAG_THRESHOLD * DRAG_THRESHOLD) {
        this._dragging = true;
        this._setHover(null, null);
      }
      return;
    }
    this._toNdc(ev, this._hoverNdc);
    this._hoverDirty = true;
  }

  handlePointerUp(ev: PointerEvent): void {
    if (!this.enabled) { this._down = null; return; }
    const down = this._down;
    this._down = null;
    if (!down) return;
    if (ev.pointerId !== undefined && down.id !== undefined && ev.pointerId !== down.id) return;
    const dx = ev.clientX - down.x;
    const dy = ev.clientY - down.y;
    if (this._dragging || (dx * dx + dy * dy) > DRAG_THRESHOLD * DRAG_THRESHOLD) {
      this._dragging = false;
      return;   // 视角操作，不当作点击
    }
    // 只处理落在画布内的抬起
    const rect = this.dom.getBoundingClientRect();
    if (ev.clientX < rect.left || ev.clientX > rect.right || ev.clientY < rect.top || ev.clientY > rect.bottom) return;
    this._toNdc(ev, this._ndc);
    this.handleClick(this._ndc);
  }

  handlePointerLeave(): void {
    this._pointerInside = false;
    this._setHover(null, null);
    this.dom.style.cursor = 'default';
  }

  handleContextMenu(ev: Event): void {
    ev.preventDefault();
    if (this.selected) this.deselect('right-click');
  }

  // -------------------------------------------------------------------------
  // 交互状态机（Oil）
  // -------------------------------------------------------------------------

  handleClick(ndc: THREE.Vector2): void {
    const game = this.game;
    if (game.isLocked && game.isLocked()) return;

    const hit = this.pickPiece(ndc);
    const cell = hit ? hit.cell : this.pickCell(ndc);

    // —— 点击棋盘外 -> 取消选择 ——
    if (!cell) { this.deselect('outside'); return; }

    const piece = game.pieceAt(cell.file, cell.rank);
    const sel = this.selected;

    if (sel) {
      // 1) 再次点击同一枚 -> 取消
      if (sel.file === cell.file && sel.rank === cell.rank) { this.deselect('toggle'); return; }

      // 2) 点击己方另一枚 -> 直接切换（不需要先取消）
      if (piece && game.canControl(piece.side) && piece.side === sel.side) {
        this.select(cell.file, cell.rank);
        return;
      }

      // 3) 合法落点 -> 走子
      const target = sel.moves.find((m) => m.file === cell.file && m.rank === cell.rank);
      if (target) {
        const from = { file: sel.file, rank: sel.rank };
        const to = { file: cell.file, rank: cell.rank };
        this.selected = null;      // 选择状态交给 game 决定何时清视觉
        game.onMove(from, to);
        return;
      }

      // 4) 非法目标 -> 说明原因，但保留选择
      const from = { file: sel.file, rank: sel.rank };
      const to = { file: cell.file, rank: cell.rank };
      const reason = (game.whyIllegal && game.whyIllegal(from, to)) || '这步棋走不了';
      game.onIllegal(from, to, reason, sel.mesh);
      return;
    }

    // —— 尚未选中 ——
    if (!piece) { if (game.onNoop) game.onNoop(cell, null); return; }
    if (!game.canControl(piece.side)) { if (game.onNoop) game.onNoop(cell, piece); return; }
    this.select(cell.file, cell.rank);
  }

  /** 选中某格棋子（会重新计算合法走法与阻挡点） */
  select(file: number, rank: number): boolean {
    const game = this.game;
    const piece = game.pieceAt(file, rank);
    if (!piece) return false;
    const moves = game.legalMoves(file, rank) || [];
    const blocked = (game.blockedPoints && game.blockedPoints(file, rank)) || [];
    const mesh = game.meshAt ? game.meshAt(file, rank) : null;
    this.selected = { file, rank, side: piece.side, type: piece.type, moves, blocked, mesh };
    game.onSelect(this.selected);
    return true;
  }

  /** 取消选择 */
  deselect(reason = 'manual'): void {
    if (!this.selected) return;
    this.selected = null;
    if (this.game.onDeselect) this.game.onDeselect(reason);
  }

  /** 外部（走子完成 / 悔棋 / 重开）强制清空选择状态 */
  reset(): void {
    this.selected = null;
    this._down = null;
    this._dragging = false;
    this._setHover(null, null);
  }

  /** 当前选中的格子 */
  getSelection(): InputSelection | null { return this.selected; }

  /** 重新计算当前选中棋子的合法走法（局面变化后调用） */
  refreshSelection(): void {
    if (!this.selected) return;
    this.select(this.selected.file, this.selected.rank);
  }

  setEnabled(v: boolean): void {
    this.enabled = !!v;
    if (!v) { this._setHover(null, null); this.dom.style.cursor = 'default'; }
  }

  // -------------------------------------------------------------------------
  // 悬停反馈
  // -------------------------------------------------------------------------

  _setHover(mesh: THREE.Object3D | null, cell: BoardCell | null): void {
    if (this._hoverMesh === mesh) return;
    this._hoverMesh = mesh;
    this._hoverCell = cell;
    if (this.game.onHover) this.game.onHover(mesh, cell);
  }

  /** 每帧调用：处理悬停射线（避免在 pointermove 里高频 raycast） */
  update(): void {
    if (!this.enabled || !this._hoverDirty || this._down) return;
    this._hoverDirty = false;
    const game = this.game;
    if (game.isLocked && game.isLocked()) { this._setHover(null, null); this.dom.style.cursor = 'default'; return; }

    const hit = this.pickPiece(this._hoverNdc);
    if (hit) {
      const piece = game.pieceAt(hit.cell.file, hit.cell.rank);
      const controllable = piece && game.canControl(piece.side);
      if (controllable) {
        this._setHover(hit.mesh, hit.cell);
        this.dom.style.cursor = 'pointer';
        return;
      }
      // 敌方棋子：若是当前选中方的合法目标，也给 pointer
      if (this.selected && this.selected.moves.some((m) => m.file === hit.cell.file && m.rank === hit.cell.rank)) {
        this._setHover(null, hit.cell);
        this.dom.style.cursor = 'pointer';
        return;
      }
      this._setHover(null, hit.cell);
      this.dom.style.cursor = 'default';
      return;
    }

    const cell = this.pickCell(this._hoverNdc);
    if (cell && this.selected && this.selected.moves.some((m) => m.file === cell.file && m.rank === cell.rank)) {
      this._setHover(null, cell);
      this.dom.style.cursor = 'pointer';
      return;
    }
    this._setHover(null, cell);
    this.dom.style.cursor = 'default';
  }

  dispose(): void {
    this.dom.removeEventListener('pointerdown', this._onPointerDown);
    this.dom.removeEventListener('pointermove', this._onPointerMove);
    window.removeEventListener('pointerup', this._onPointerUp);
    this.dom.removeEventListener('pointerleave', this._onPointerLeave);
    this.dom.removeEventListener('pointercancel', this._onPointerLeave);
    this.dom.removeEventListener('contextmenu', this._onContextMenu);
  }
}

/** 工具：格子 -> 世界坐标（供外部复用，避免重复 import） */
export function cellToWorld(file: number, rank: number): { x: number, z: number } { return toWorld(file, rank); }

export function createInputSystem(cfg: InputSystemCfg): InputSystem { return new InputSystem(cfg); }

export default InputSystem;

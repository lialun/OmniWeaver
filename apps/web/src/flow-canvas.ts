import {
  createElement as h,
  useState,
  useRef,
  useLayoutEffect,
  type CSSProperties,
} from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { createClientId } from './client-id';
import {
  ReactFlow,
  Background,
  MiniMap,
  ViewportPortal,
  Handle,
  Position,
  BaseEdge,
  EdgeLabelRenderer,
  getSmoothStepPath,
  getViewportForBounds,
  useNodesState,
  useEdgesState,
  useNodes,
  useViewport,
  type Node,
  type Edge,
  type NodeProps,
  type EdgeProps,
  type ReactFlowInstance,
  type Viewport,
} from '@xyflow/react';
import { graphlib, layout } from '@dagrejs/dagre';
import '@xyflow/react/dist/style.css';
import { activeLanguage } from './i18n';
const tr = (zh: string, en: string) => (activeLanguage() === 'en' ? en : zh);
const minimumZoom = 0.01;

export interface FlowNode {
  id: string;
  label: string;
  kind: string;
  html: string;
  height?: number;
  width?: number;
  external?: boolean;
  inactive?: boolean;
  /** Optional on-demand lane, placed below the automatic flow without changing edges. */
  secondary?: boolean;
  status?: string;
}
export interface FlowEdge {
  from: string;
  to: string;
  label: string;
  tentative?: boolean;
  active?: boolean;
  details?: { label: string; value: string }[];
}
interface CanvasOptions {
  label: string;
  toolbar?: HTMLElement;
  select: (id: string) => void;
  resize?: () => void;
  scroll?: () => void;
  labelsOnDemand?: boolean;
  fitInitialChain?: boolean;
  controls: { zoomIn: string; zoomOut: string; fit: string; actual: string };
}
type CanvasNode = Node<{ model: FlowNode; dimmed?: boolean }, 'artifact'>;
type CanvasEdge = Edge<
  { model: FlowEdge; dimmed?: boolean; lane?: number; labelVisible?: boolean },
  'connection'
>;

/** Keep disconnected chains separate and pack short chains into rows. */
export function layoutFlow(nodes: FlowNode[], edges: FlowEdge[]) {
  const ids = new Set(nodes.map((node) => node.id));
  const valid = edges.filter((edge) => ids.has(edge.from) && ids.has(edge.to));
  const remaining = new Set(ids),
    groups: FlowNode[][] = [];
  while (remaining.size) {
    const members = new Set([remaining.values().next().value!]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const edge of valid) {
        if (members.has(edge.from) && !members.has(edge.to)) {
          members.add(edge.to);
          changed = true;
        }
        if (members.has(edge.to) && !members.has(edge.from)) {
          members.add(edge.from);
          changed = true;
        }
      }
    }
    for (const id of members) remaining.delete(id);
    groups.push(nodes.filter((node) => members.has(node.id)));
  }
  groups.sort(
    (a, b) =>
      b.filter((n) => n.kind === 'workflow' || n.kind === 'step').length -
      a.filter((n) => n.kind === 'workflow' || n.kind === 'step').length,
  );
  const positions = new Map<string, { x: number; y: number }>();
  const sections: {
    ids: string[];
    label: string;
    width: number;
    height: number;
  }[] = [];
  let y = 56,
    x = 24,
    rowHeight = 0,
    width = 0;
  for (const group of groups) {
    const rankGap = group.some((node) => node.kind === 'workflow') ? 112 : 132;
    const graph = new graphlib.Graph()
      .setGraph({
        rankdir: 'LR',
        ranksep: rankGap,
        nodesep: 64,
        marginx: 24,
        marginy: 30,
      })
      .setDefaultEdgeLabel(() => ({}));
    const primary = group.filter((node) => !node.secondary);
    const mainGroup = primary.length ? primary : group;
    const manualGroup = primary.length
      ? group.filter((node) => node.secondary)
      : [];
    const mainIds = new Set(mainGroup.map((node) => node.id));
    for (const node of mainGroup)
      graph.setNode(node.id, {
        width: node.width ?? 232,
        height: node.height ?? 108,
      });
    for (const edge of valid)
      if (mainIds.has(edge.from) && mainIds.has(edge.to))
        graph.setEdge(edge.from, edge.to, { weight: edge.tentative ? 1 : 3 });
    layout(graph);
    // Keep an unbranched execution path on one baseline. Branching graphs retain Dagre's lanes.
    const processIds = new Set(
      mainGroup
        .filter((node) => ['workflow', 'step', 'start'].includes(node.kind))
        .map((node) => node.id),
    );
    const execution = valid.filter(
      (edge) =>
        !edge.tentative && processIds.has(edge.from) && processIds.has(edge.to),
    );
    while (processIds.size) {
      const chain = new Set([processIds.values().next().value!]);
      let expanded = true;
      while (expanded) {
        expanded = false;
        for (const edge of execution)
          if (chain.has(edge.from) || chain.has(edge.to))
            for (const id of [edge.from, edge.to])
              if (!chain.has(id)) {
                chain.add(id);
                expanded = true;
              }
      }
      for (const id of chain) processIds.delete(id);
      if (
        chain.size > 1 &&
        [...chain].some((id) => !execution.some((edge) => edge.to === id)) &&
        [...chain].every(
          (id) =>
            execution.filter((edge) => edge.from === id).length <= 1 &&
            execution.filter((edge) => edge.to === id).length <= 1,
        )
      ) {
        const anchor = [...chain]
          .map((id) => graph.node(id))
          .sort((a, b) => a.x - b.x)[0];
        for (const id of chain) graph.node(id).y = anchor.y;
      }
    }
    const secondaryStarts = new Map<string, FlowNode>();
    const pairedStarts = new Set<string>();
    for (const node of manualGroup) {
      if (node.kind !== 'start') continue;
      const edge = valid.find(
        (edge) => edge.from === node.id && !mainIds.has(edge.to),
      );
      if (!edge) continue;
      secondaryStarts.set(edge.to, node);
      pairedStarts.add(node.id);
    }
    const groupWidth = Math.max(
      (graph.graph().width ?? 0) + 32,
      ...manualGroup.map((node) => {
        const start = secondaryStarts.get(node.id);
        return start
          ? 24 + (start.width ?? 232) + rankGap + (node.width ?? 232) + 32
          : 0;
      }),
    );
    let groupHeight = (graph.graph().height ?? 0) + 48;
    if (x > 24 && x + groupWidth > 1600) {
      x = 24;
      y += rowHeight + 40;
      rowHeight = 0;
    }
    let bottom = 0;
    for (const node of mainGroup) {
      const p = graph.node(node.id),
        w = node.width ?? 232,
        nh = node.height ?? 108;
      positions.set(node.id, { x: p.x - w / 2 + x, y: p.y - nh / 2 + y });
      bottom = Math.max(bottom, p.y + nh / 2);
      width = Math.max(width, p.x + w / 2 + x + 30);
    }
    let manualY = bottom + 64;
    for (const node of manualGroup) {
      if (pairedStarts.has(node.id)) continue;
      const destination = valid.find(
        (edge) => edge.from === node.id && mainIds.has(edge.to),
      );
      const target = destination ? graph.node(destination.to) : undefined;
      const lastProcess = mainGroup
        .filter((node) => node.kind === 'workflow' || node.kind === 'step')
        .at(-1);
      const nearbyWriter = destination?.tentative
        ? valid
            .filter(
              (edge) =>
                edge.tentative &&
                edge.to === destination.to &&
                mainIds.has(edge.from),
            )
            .map((edge) => graph.node(edge.from))
            .sort((a, b) => b.x - a.x)[0]
        : undefined;
      const fallback =
        nearbyWriter ?? (lastProcess ? graph.node(lastProcess.id) : undefined);
      const nodeWidth = node.width ?? 232,
        nodeHeight = node.height ?? 108;
      const start = secondaryStarts.get(node.id);
      const startWidth = start?.width ?? 232;
      const startHeight = start?.height ?? 108;
      const manualX = start
        ? Math.max(
            startWidth + rankGap + 24,
            (fallback?.x ?? 0) - nodeWidth / 2,
          )
        : target
          ? Math.max(
              24,
              target.x - (target.width ?? 232) / 2 - rankGap - nodeWidth,
            )
          : fallback
            ? fallback.x - nodeWidth / 2
            : 24;
      positions.set(node.id, { x: manualX + x, y: manualY + y });
      width = Math.max(width, manualX + x + nodeWidth + 30);
      if (start)
        positions.set(start.id, {
          x: manualX + x - startWidth - rankGap,
          y: manualY + (nodeHeight - startHeight) / 2 + y,
        });
      manualY += Math.max(nodeHeight, start ? startHeight : 0) + 48;
      bottom = Math.max(bottom, manualY);
    }
    groupHeight = Math.max(groupHeight, bottom + 48);
    const main = group.filter(
      (n) => n.kind === 'workflow' || n.kind === 'step',
    );
    sections.push({
      ids: group.map((n) => n.id),
      label: main[0]?.label ?? group[0].label,
      width: groupWidth,
      height: groupHeight,
    });
    x += groupWidth + 40;
    rowHeight = Math.max(rowHeight, bottom + 32);
  }
  return {
    positions,
    width: Math.max(400, width),
    height: Math.max(320, y + rowHeight),
    sections,
  };
}
function ArtifactNode({ id, data, selected }: NodeProps<CanvasNode>) {
  const model = data.model,
    start = model.kind === 'start';
  const classes = [
    'flow-object',
    'kind-' + model.kind,
    selected ? 'selected' : '',
    model.external ? 'is-external' : '',
    model.inactive ? 'is-inactive' : '',
    data.dimmed ? 'is-dimmed' : '',
    model.kind === 'step' ? 'task-node' : '',
    id === '@trigger' ? 'task-trigger' : '',
  ]
    .filter(Boolean)
    .join(' ');
  return h(
    'div',
    { className: 'flow-node-shell' },
    model.kind !== 'start' && id !== '@trigger'
      ? h(Handle, {
          type: 'target',
          position: Position.Left,
          isConnectable: false,
        })
      : null,
    ...(model.kind === 'table'
      ? (['upper', 'lower'] as const).map((id) =>
          h(Handle, {
            key: id,
            id,
            type: 'target',
            position: Position.Left,
            isConnectable: false,
            style: { top: id === 'upper' ? '29%' : '71%', opacity: 0 },
          }),
        )
      : []),
    h('button', {
      type: 'button',
      className: classes,
      'data-flow-node': id,
      'data-node': model.kind === 'step' ? id : undefined,
      'data-trigger': id === '@trigger' ? 'true' : undefined,
      'data-external': model.external ? 'true' : undefined,
      'data-inactive': model.inactive ? 'true' : undefined,
      'data-status': model.status,
      'data-node-label': model.label,
      'aria-pressed': selected,
      style: {
        position: 'relative',
        left: 'auto',
        top: 'auto',
        width: model.width ?? 232,
        height: model.height ?? 108,
      } as CSSProperties,
      dangerouslySetInnerHTML: { __html: model.html },
    }),
    model.kind !== 'end' && model.kind !== 'view'
      ? h(Handle, {
          type: 'source',
          position: Position.Right,
          isConnectable: false,
          style: start
            ? { left: (model.width ?? 180) / 2 + 8, top: 52, right: 'auto' }
            : undefined,
        })
      : null,
  );
}
function roundedPath(points: { x: number; y: number }[]) {
  let path = `M ${points[0].x},${points[0].y}`;
  for (let i = 1; i < points.length - 1; i++) {
    const a = points[i - 1],
      b = points[i],
      c = points[i + 1];
    const ab = Math.hypot(b.x - a.x, b.y - a.y),
      bc = Math.hypot(c.x - b.x, c.y - b.y);
    const r = Math.min(14, ab / 2, bc / 2);
    if (!ab || !bc) continue;
    path += ` L ${b.x - ((b.x - a.x) / ab) * r},${b.y - ((b.y - a.y) / ab) * r} Q ${b.x},${b.y} ${b.x + ((c.x - b.x) / bc) * r},${b.y + ((c.y - b.y) / bc) * r}`;
  }
  const end = points.at(-1)!;
  return path + ` L ${end.x},${end.y}`;
}
function ConnectionEdge(props: EdgeProps<CanvasEdge>) {
  const [expanded, setExpanded] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [labelOffset, setLabelOffset] = useState(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => {
    setExpanded(false);
    trigger.current?.focus();
  };
  const viewport = useViewport();
  const { zoom } = viewport;
  const nodes = useNodes<CanvasNode>();
  let [path, x, y] = getSmoothStepPath({
    ...props,
    borderRadius: 14,
    offset: 26,
  });
  // A long edge must not imply that it passes through an unrelated workflow.
  // Route around intervening cards; recompute as their positions change.
  const between = nodes.filter(
    (node) =>
      !node.hidden &&
      node.id !== props.source &&
      node.id !== props.target &&
      node.data.model.kind !== 'start' &&
      node.position.x > props.sourceX &&
      node.position.x + (node.width ?? 232) < props.targetX,
  );
  const obstacles = between.filter(
    (node) =>
      node.position.y < Math.max(props.sourceY, props.targetY) + 14 &&
      node.position.y + (node.height ?? 108) >
        Math.min(props.sourceY, props.targetY) - 14,
  );
  const dataPort =
    props.targetHandleId === 'upper' || props.targetHandleId === 'lower';
  if (obstacles.length || (dataPort && props.targetX - props.sourceX > 90)) {
    const lower =
      props.targetHandleId === 'lower' ||
      (!dataPort && props.sourceY > props.targetY + 36);
    const sibling = props.data?.lane ?? 0;
    const offset = 36 + sibling * 20;
    const lane = obstacles.length
      ? lower
        ? Math.max(
            props.sourceY,
            props.targetY,
            ...obstacles.map((node) => node.position.y + (node.height ?? 108)),
          ) + offset
        : Math.min(
            props.sourceY,
            props.targetY,
            ...obstacles.map((node) => node.position.y),
          ) - offset
      : props.sourceY;
    const approach = Math.min(
      24 + sibling * 10,
      (props.targetX - props.sourceX) / 3,
    );
    path = roundedPath([
      { x: props.sourceX, y: props.sourceY },
      { x: props.sourceX + approach, y: props.sourceY },
      { x: props.sourceX + approach, y: lane },
      { x: props.targetX - approach, y: lane },
      { x: props.targetX - approach, y: props.targetY },
      { x: props.targetX, y: props.targetY },
    ]);
    x = (props.sourceX + props.targetX) / 2;
    y = lane;
  }
  const model = props.data!.model;
  const emphasized = Boolean(
    hovered || focused || expanded || props.data?.labelVisible,
  );
  useLayoutEffect(() => {
    const label = trigger.current;
    if (!label || !emphasized) {
      setLabelOffset(0);
      return;
    }
    // Move only an obscured caption, leaving its wire and the canvas underneath
    // floating controls continuous and interactive.
    const measure = () => {
      if (!label.checkVisibility()) return;
      const rect = label.getBoundingClientRect();
      const top = rect.top - labelOffset;
      const controls = new Set<HTMLElement>();
      for (const px of [
        rect.left + 1,
        rect.left + rect.width / 2,
        rect.right - 1,
      ])
        for (const py of [top + 1, top + rect.height - 1])
          for (const element of document.elementsFromPoint(px, py)) {
            const control = element.closest<HTMLElement>(
              '[data-flow-overlay] button, [data-flow-overlay] select',
            );
            if (control) controls.add(control);
          }
      const obstacles = [...controls].map((control) =>
        control.getBoundingClientRect(),
      );
      const host = label.closest('.flow-viewport')!.getBoundingClientRect();
      const candidates = obstacles.length
        ? [
            Math.min(
              ...obstacles.map(
                (obstacle) => obstacle.top - top - rect.height - 6,
              ),
            ),
            Math.max(...obstacles.map((obstacle) => obstacle.bottom - top + 6)),
          ]
        : [0];
      const fitting = candidates.filter(
        (offset) =>
          top + offset >= host.top + 4 &&
          top + offset + rect.height <= host.bottom - 4,
      );
      setLabelOffset(
        (fitting.length ? fitting : candidates).sort(
          (a, b) => Math.abs(a) - Math.abs(b),
        )[0],
      );
    };
    measure();
    const resize = new ResizeObserver(measure);
    resize.observe(label);
    const host = label.closest('.flow-viewport');
    if (host) resize.observe(host);
    return () => resize.disconnect();
  }, [emphasized, labelOffset, viewport.x, viewport.y, zoom, x, y]);
  return h(
    'g',
    {
      onMouseEnter: () => setHovered(true),
      onMouseLeave: () => setHovered(false),
      'data-flow-from': model.from,
      'data-flow-to': model.to,
      className:
        'flow-edge' +
        (model.active ? ' is-running' : '') +
        (model.tentative ? ' tentative' : '') +
        (props.data?.dimmed ? ' is-dimmed' : ''),
    },
    h(BaseEdge, {
      id: props.id,
      path,
      markerEnd: props.markerEnd,
      style: {
        stroke: model.tentative ? 'var(--graph-edge)' : 'var(--graph-trigger)',
        strokeWidth: 1.65,
      },
    }),
    h(
      EdgeLabelRenderer,
      null,
      h(
        'div',
        {
          className:
            'flow-edge-caption nodrag nopan' +
            (emphasized ? ' is-emphasized' : '') +
            (props.data?.dimmed ? ' is-dimmed' : ''),
          style: {
            position: 'absolute',
            transform: `translate(${x}px,${y}px) scale(${1 / zoom}) translate(-50%, -50%) translateY(${labelOffset}px)`,
            '--flow-edge-gap': `${Math.max(100, props.targetX - props.sourceX - 12)}px`,
          } as CSSProperties,
        },
        h(
          'button',
          {
            type: 'button',
            className: 'flow-edge-label',
            ref: trigger,
            title: model.label,
            'aria-label':
              tr('连接详情：', 'Connection details: ') + model.label,
            'aria-expanded': expanded,
            onFocus: () => setFocused(true),
            onBlur: () => setFocused(false),
            onClick: (event) => {
              event.stopPropagation();
              setExpanded(!expanded);
            },
            onKeyDown: (event) => {
              if (event.key === 'Escape') {
                event.stopPropagation();
                close();
              }
            },
          },
          model.label,
        ),
        expanded
          ? h(
              'div',
              {
                className: 'flow-edge-popover nowheel',
                role: 'region',
                'aria-label': tr('连接详情', 'Connection details'),
                onKeyDown: (event) => {
                  if (event.key !== 'Escape') return;
                  event.preventDefault();
                  event.stopPropagation();
                  close();
                },
              },
              h('strong', null, model.label),
              h(
                'dl',
                null,
                ...(
                  model.details ?? [
                    {
                      label: tr('连接', 'Connection'),
                      value: model.tentative
                        ? tr(
                            '读取数据，不自动触发执行',
                            'Reads data; does not trigger a run',
                          )
                        : model.label,
                    },
                  ]
                ).map((detail, i) =>
                  h(
                    'div',
                    { key: i },
                    h('dt', null, detail.label),
                    h('dd', null, detail.value),
                  ),
                ),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'text-button',
                  onClick: close,
                },
                tr('关闭详情', 'Close details'),
              ),
            )
          : null,
      ),
    ),
  );
}
const nodeTypes = { artifact: ArtifactNode },
  edgeTypes = { connection: ConnectionEdge };

export class FlowCanvas {
  scale = 1;
  private readonly canvasId = 'flow-' + createClientId();
  private reactRoot: Root;
  private api?: ReactFlowInstance<CanvasNode, CanvasEdge>;
  private selected = '';
  private initialNodes: CanvasNode[];
  private initialEdges: CanvasEdge[];
  private dead = false;
  private cleanup = () => {};
  private pendingCenter = false;
  private chainOnly = false;
  private savedViewport?: Viewport;
  private notify = () => {};
  private sections: ReturnType<typeof layoutFlow>['sections'];
  constructor(
    readonly root: HTMLElement,
    readonly models: FlowNode[],
    readonly connections: FlowEdge[],
    readonly options: CanvasOptions,
  ) {
    const { positions, sections } = layoutFlow(models, connections);
    this.sections = sections;
    this.initialNodes = models.map((model) => ({
      id: model.id,
      type: 'artifact',
      position: positions.get(model.id)!,
      data: { model },
      width: model.width ?? 232,
      height: model.height ?? 108,
      draggable: true,
      connectable: false,
      focusable: false,
    }));
    const modelsById = new Map(models.map((model) => [model.id, model]));
    const lanes = new Map<string, number>();
    this.initialEdges = connections
      .filter((edge) => positions.has(edge.from) && positions.has(edge.to))
      .map((model, i) => {
        const source = modelsById.get(model.from)!;
        const target = modelsById.get(model.to)!;
        const from = positions.get(model.from)!;
        const to = positions.get(model.to)!;
        const gap = to.x - from.x - (source.width ?? 232);
        const centerDelta =
          from.y +
          (source.height ?? 108) / 2 -
          to.y -
          (target.height ?? 108) / 2;
        const tableWrite =
          model.tentative && target.kind === 'table' && gap > 90;
        const targetHandle = tableWrite
          ? centerDelta > 40
            ? 'lower'
            : centerDelta < -40 || gap > 300
              ? 'upper'
              : undefined
          : undefined;
        const key =
          targetHandle || gap > 300
            ? model.to + ':' + (targetHandle ?? 'bypass')
            : undefined;
        const lane = key ? (lanes.get(key) ?? 0) : 0;
        if (key) lanes.set(key, lane + 1);
        return {
          id: `edge-${i}`,
          source: model.from,
          target: model.to,
          ariaLabel: `${source.label} → ${target.label}${model.label ? ' · ' + model.label : ''}`,
          ...(targetHandle ? { targetHandle } : {}),
          type: 'connection',
          data: { model, lane },
          markerEnd: {
            type: 'arrowclosed',
            width: 16,
            height: 16,
            color: model.tentative
              ? 'var(--graph-edge)'
              : 'var(--graph-trigger)',
          },
          focusable: false,
        };
      });
    root.classList.add('flow-canvas', 'flow-canvas-react');
    root.classList.toggle(
      'flow-labels-on-demand',
      Boolean(options.labelsOnDemand),
    );
    root.innerHTML = `<div class="flow-viewport" tabindex="0" role="region" aria-label="${options.label.replaceAll('"', '&quot;')}"><div class="flow-react-root"></div></div>`;
    const viewport = root.querySelector<HTMLElement>('.flow-viewport')!;
    const toolbar = options.toolbar;
    if (toolbar) {
      toolbar.setAttribute('data-flow-toolbar', '');
      toolbar.setAttribute('data-flow-overlay', '');
      viewport.append(toolbar);
    }
    const controller = this;
    const initialChain = options.fitInitialChain ? sections[0] : undefined;
    const initialChainNodes = initialChain
      ? this.initialNodes.filter((node) => initialChain.ids.includes(node.id))
      : [];
    const initialViewport = initialChainNodes.length
      ? this.viewportFor(initialChainNodes, true)
      : { x: 18, y: 12, zoom: 1 };
    function Diagram() {
      const [nodes, , onNodesChange] = useNodesState<CanvasNode>(
        controller.initialNodes,
      );
      const [edges, , onEdgesChange] = useEdgesState<CanvasEdge>(
        controller.initialEdges,
      );
      const [zoom, setZoom] = useState(initialViewport.zoom);
      const [ready, setReady] = useState(false);
      const initialized = useRef(false);
      const [, refreshControls] = useState(0);
      controller.notify = () => refreshControls((v) => v + 1);
      const onInit = (api: ReactFlowInstance<CanvasNode, CanvasEdge>) => {
        controller.api = api;
        if (initialized.current) return;
        initialized.current = true;
        requestAnimationFrame(() => {
          if (controller.dead) return;
          if (controller.selected)
            controller.applyFocus(controller.pendingCenter);
          else if (initialChain) controller.fit(initialChain.ids);
          else if (controller.sections.length === 1) {
            const { width, height } = controller.sections[0];
            if (
              width * 0.7 < controller.root.clientWidth &&
              height * 0.7 < controller.root.clientHeight
            )
              controller.fit();
          }
          setReady(true);
        });
      };
      const zoomBy = (amount: number) => {
        const api = controller.api;
        if (api)
          void api.zoomTo(
            Math.max(minimumZoom, Math.min(2, api.getZoom() + amount)),
          );
      };
      return h(
        ReactFlow<CanvasNode, CanvasEdge>,
        {
          id: controller.canvasId,
          nodes,
          edges,
          nodeTypes,
          edgeTypes,
          onInit,
          onNodesChange,
          onEdgesChange,
          nodesDraggable: true,
          nodesConnectable: false,
          edgesReconnectable: false,
          deleteKeyCode: null,
          ariaLabelConfig: {
            'node.a11yDescription.default': tr(
              '按 Enter 或空格选择节点，方向键移动节点，Escape 取消选择。',
              'Press Enter or Space to select a node, arrow keys to move it, and Escape to cancel selection.',
            ),
            'edge.a11yDescription.default': tr(
              '工作流连接。通过连接详情查看用途。',
              'Workflow connection. Open connection details to inspect its purpose.',
            ),
          },
          panOnDrag: [0, 1],
          preventScrolling: false,
          // Remote browsers can forward finger swipes as wheel events.
          panOnScroll: true,
          zoomOnScroll: false,
          zoomOnPinch: true,
          zoomOnDoubleClick: false,
          minZoom: minimumZoom,
          maxZoom: 2,
          defaultViewport: initialViewport,
          onMove: (_event, viewport) => {
            controller.scale = viewport.zoom;
            setZoom(viewport.zoom);
          },
          onNodeClick: (_event, node) => controller.options.select(node.id),
          onKeyDown: (event) => {
            const api = controller.api;
            if (
              !api ||
              !(event.target as HTMLElement).classList.contains(
                'react-flow__pane',
              )
            )
              return;
            const direction: { [key: string]: [number, number] } = {
              ArrowLeft: [60, 0],
              ArrowRight: [-60, 0],
              ArrowUp: [0, 60],
              ArrowDown: [0, -60],
            };
            const delta = direction[event.key];
            if (delta) {
              event.preventDefault();
              const viewport = api.getViewport();
              void api.setViewport({
                ...viewport,
                x: viewport.x + delta[0],
                y: viewport.y + delta[1],
              });
            }
          },
          proOptions: undefined,
          fitView: false,
        },
        h(Background, { gap: 24, size: 0.7, color: 'var(--graph-dot)' }),
        controller.sections.length > 1 && !controller.chainOnly
          ? h(
              ViewportPortal,
              null,
              ...controller.sections.map((section, i) => {
                const members = nodes.filter((node) =>
                  section.ids.includes(node.id),
                );
                const left = Math.min(
                  ...members.map((node) => node.position.x),
                );
                const top = Math.min(...members.map((node) => node.position.y));
                return h(
                  'div',
                  {
                    key: i,
                    className: 'flow-chain-frame',
                    style: {
                      left: left - 20,
                      top: top - 42,
                      width:
                        Math.max(
                          ...members.map(
                            (node) => node.position.x + (node.width ?? 232),
                          ),
                        ) -
                        left +
                        40,
                      height:
                        Math.max(
                          ...members.map(
                            (node) => node.position.y + (node.height ?? 108),
                          ),
                        ) -
                        top +
                        64,
                    },
                  },
                  h('span', { className: 'flow-chain-caption' }, section.label),
                );
              }),
            )
          : null,
        h(MiniMap<CanvasNode>, {
          pannable: true,
          zoomable: true,
          onClick: (_event, position) => {
            void controller.api?.setCenter(position.x, position.y, {
              zoom: controller.api.getZoom(),
            });
          },
          nodeColor: (node) =>
            node.data.model.external
              ? '#bac5d0'
              : node.data.model.kind === 'start'
                ? '#3c6979'
                : node.data.model.kind === 'end'
                  ? '#bb9a5d'
                  : '#54a393',
          maskColor: 'var(--graph-map-mask)',
          ariaLabel: tr('流程缩略导航', 'Workflow minimap'),
          style: {
            width: 144,
            height: 88,
            right: 12,
          },
        }),
        h(
          'div',
          {
            className: 'flow-canvas-controls nodrag nopan',
            'data-flow-overlay': '',
          },
          h(
            'button',
            {
              type: 'button',
              'data-canvas-out': '',
              disabled: !ready,
              'aria-label': options.controls.zoomOut,
              onClick: () => zoomBy(-0.15),
            },
            '−',
          ),
          h(
            'output',
            { 'data-canvas-scale': '' },
            `${Math.round(zoom * 100)}%`,
          ),
          h(
            'button',
            {
              type: 'button',
              'data-canvas-in': '',
              disabled: !ready,
              'aria-label': options.controls.zoomIn,
              onClick: () => zoomBy(0.15),
            },
            '＋',
          ),
          h(
            'button',
            {
              type: 'button',
              'data-canvas-fit': '',
              disabled: !ready,
              onClick: () => controller.fit(),
            },
            options.controls.fit,
          ),
          h(
            'button',
            {
              type: 'button',
              'data-canvas-actual': '',
              disabled: !ready,
              onClick: () => void controller.api?.zoomTo(1),
            },
            options.controls.actual,
          ),
          h(
            'button',
            {
              type: 'button',
              'data-canvas-chain': '',
              title: tr(
                '隐藏无关节点；长链可拖动查看',
                'Hide unrelated nodes; pan to explore long chains',
              ),
              disabled: !ready || !controller.selected,
              'aria-pressed': controller.chainOnly,
              onClick: () => controller.toggleChain(),
            },
            controller.chainOnly
              ? tr('返回全部', 'Show all')
              : tr('聚焦链路', 'Focus chain'),
          ),
          h(
            'button',
            {
              type: 'button',
              'data-canvas-layout': '',
              disabled: !ready,
              onClick: () => controller.resetLayout(),
            },
            tr('重新整理', 'Arrange'),
          ),
          controller.chainOnly
            ? h(
                'span',
                { className: 'flow-hidden-count', role: 'status' },
                tr('已隐藏 ', 'Hidden: ') +
                  (controller.models.length - controller.related().size) +
                  tr(' 个节点', ' nodes'),
              )
            : null,
        ),
      );
    }
    const keyboard = (event: KeyboardEvent) => {
      if (event.target !== viewport || !this.api) return;
      const delta = (
        {
          ArrowLeft: [60, 0],
          ArrowRight: [-60, 0],
          ArrowUp: [0, 60],
          ArrowDown: [0, -60],
        } as Record<string, number[]>
      )[event.key];
      if (delta) {
        event.preventDefault();
        const position = this.api.getViewport();
        void this.api.setViewport({
          ...position,
          x: position.x + delta[0],
          y: position.y + delta[1],
        });
      }
    };
    viewport.addEventListener('keydown', keyboard);
    const resize = options.resize
      ? new ResizeObserver(options.resize)
      : undefined;
    resize?.observe(root);
    if (options.resize) window.addEventListener('resize', options.resize);
    if (options.scroll)
      window.addEventListener('scroll', options.scroll, {
        capture: true,
        passive: true,
      });
    this.cleanup = () => {
      viewport.removeEventListener('keydown', keyboard);
      resize?.disconnect();
      toolbar?.remove();
      if (options.resize) window.removeEventListener('resize', options.resize);
      if (options.scroll)
        window.removeEventListener('scroll', options.scroll, true);
    };
    this.reactRoot = createRoot(root.querySelector('.flow-react-root')!);
    flushSync(() => this.reactRoot.render(h(Diagram)));
  }
  private applyFocus(center: boolean) {
    if (!this.api || this.dead) return;
    const related = this.related();
    this.api.setNodes((nodes) =>
      nodes.map((node) => ({
        ...node,
        selected: node.id === this.selected,
        hidden: this.chainOnly && !related.has(node.id),
        data: {
          ...node.data,
          dimmed: Boolean(this.selected) && !related.has(node.id),
        },
      })),
    );
    this.api.setEdges((edges) =>
      edges.map((edge) => ({
        ...edge,
        hidden:
          this.chainOnly &&
          (!related.has(edge.source) || !related.has(edge.target)),
        data: {
          ...edge.data!,
          labelVisible:
            Boolean(this.selected) &&
            (edge.source === this.selected || edge.target === this.selected),
          dimmed:
            Boolean(this.selected) &&
            (!related.has(edge.source) || !related.has(edge.target)),
        },
      })),
    );
    this.notify();
    if (center && this.selected) {
      const node = this.api.getNode(this.selected);
      if (node) {
        const zoom = Math.max(0.85, this.api.getZoom());
        const area = this.drawingArea();
        void this.api.setViewport({
          x:
            area.width / 2 - (node.position.x + (node.width ?? 232) / 2) * zoom,
          y:
            area.top +
            area.height / 2 -
            (node.position.y + (node.height ?? 108) / 2) * zoom,
          zoom,
        });
      }
    }
  }
  focus(id: string, center = false) {
    this.selected = id;
    if (!id && this.chainOnly) this.toggleChain();
    this.pendingCenter = center;
    this.applyFocus(center);
  }
  private related() {
    if (!this.selected) return new Set(this.models.map((n) => n.id));
    const walk = (upstream: boolean) => {
      const ids = new Set([this.selected]);
      let changed = true;
      while (changed) {
        changed = false;
        for (const edge of this.connections) {
          const from = upstream ? edge.to : edge.from,
            to = upstream ? edge.from : edge.to;
          if (ids.has(from) && !ids.has(to)) {
            ids.add(to);
            changed = true;
          }
        }
      }
      return ids;
    };
    return new Set([...walk(true), ...walk(false)]);
  }
  private drawingArea() {
    const canvas =
      this.root.querySelector<HTMLElement>('.react-flow') ?? this.root;
    const bounds = canvas.getBoundingClientRect();
    const top = Math.max(
      12,
      ...[...this.root.querySelectorAll<HTMLElement>('[data-flow-toolbar]')]
        .filter((node) => node.checkVisibility())
        .map((node) => node.getBoundingClientRect().bottom - bounds.top + 12),
    );
    const bottom = Math.max(
      50,
      ...[
        ...this.root.querySelectorAll<HTMLElement>(
          '.flow-canvas-controls, .react-flow__minimap',
        ),
      ]
        .filter((node) => node.checkVisibility())
        .map(
          (node) =>
            Math.max(0, bounds.bottom - node.getBoundingClientRect().top) + 12,
        ),
    );
    return {
      width: Math.max(1, canvas.clientWidth),
      height: Math.max(1, canvas.clientHeight - top - bottom),
      top,
    };
  }
  private viewportFor(nodes: CanvasNode[], keepReadable = false) {
    const x = Math.min(...nodes.map((n) => n.position.x));
    const y = Math.min(...nodes.map((n) => n.position.y));
    const width =
      Math.max(...nodes.map((n) => n.position.x + (n.width ?? 232))) - x;
    const height =
      Math.max(...nodes.map((n) => n.position.y + (n.height ?? 108))) - y;
    const area = this.drawingArea();
    const result = getViewportForBounds(
      { x, y, width, height },
      area.width,
      area.height,
      minimumZoom,
      1,
      '24px',
    );
    if (keepReadable && result.zoom < 0.65) {
      const target =
        nodes.find((node) => node.id === this.selected) ??
        nodes.find((node) =>
          ['workflow', 'step'].includes(node.data.model.kind),
        ) ??
        nodes[0];
      return {
        x:
          area.width / 2 -
          (target.position.x + (target.width ?? 232) / 2) * 0.85,
        y:
          area.top +
          area.height / 2 -
          (target.position.y + (target.height ?? 108) / 2) * 0.85,
        zoom: 0.85,
      };
    }
    return { ...result, y: result.y + area.top };
  }
  private fit(ids?: string[]) {
    if (!this.api) return;
    const nodes = this.api
      .getNodes()
      .filter((n) => !n.hidden && (!ids || ids.includes(n.id)));
    if (!nodes.length) return;
    void this.api.setViewport(this.viewportFor(nodes, Boolean(ids)));
  }
  private toggleChain() {
    if (!this.api) return;
    this.chainOnly = !this.chainOnly;
    if (this.chainOnly) this.savedViewport = this.api.getViewport();
    this.applyFocus(false);
    if (this.chainOnly) this.fit([...this.related()]);
    else if (this.savedViewport) void this.api.setViewport(this.savedViewport);
  }
  private resetLayout() {
    if (!this.api) return;
    const { positions } = layoutFlow(this.models, this.connections);
    this.api.setNodes((nodes) =>
      nodes.map((node) => ({ ...node, position: positions.get(node.id)! })),
    );
    requestAnimationFrame(() => {
      if (!this.dead)
        this.fit(this.chainOnly ? [...this.related()] : undefined);
    });
  }
  updateNodes(models: FlowNode[]) {
    if (this.dead) return;
    const byId = new Map(models.map((model) => [model.id, model]));
    this.models.splice(0, this.models.length, ...models);
    this.api?.setNodes((nodes) =>
      nodes.map((node) => {
        const model = byId.get(node.id);
        return model ? { ...node, data: { ...node.data, model } } : node;
      }),
    );
  }
  updateEdges(edges: FlowEdge[]) {
    if (this.dead) return;
    this.connections.splice(0, this.connections.length, ...edges);
    this.api?.setEdges((current) =>
      current.map((edge) => {
        const model = edges.find(
          (model) => model.from === edge.source && model.to === edge.target,
        );
        return model ? { ...edge, data: { ...edge.data!, model } } : edge;
      }),
    );
  }
  destroy() {
    this.dead = true;
    this.cleanup();
    this.reactRoot.unmount();
  }
}

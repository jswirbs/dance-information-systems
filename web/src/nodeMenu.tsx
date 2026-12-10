import type { EntityType } from "../../shared/types";
import { Popover } from "./Popover";

export type NodeMenuTarget = {
  name: string;
  seed: boolean;
  entityType: EntityType;
  discogsId: number;
};

export type NodeMenuState = NodeMenuTarget & {
  left: number;
  top: number;
};

type MenuFlags = {
  seed: boolean;
  replace: boolean;
  stops: boolean;
  explore: boolean;
  path: boolean;
  remove: boolean;
};

export function placeNodeMenu(target: NodeMenuTarget, x: number, y: number, flags: MenuFlags): NodeMenuState {
  return {
    ...target,
    ...menuPosition(x, y, menuHeight(flags)),
  };
}

export function NodeContextMenu({
  menu,
  onClose,
  seedCount = 0,
  onToggleSeed,
  onReplaceSeed,
  onSetStop,
  onExploreNode,
  onStartPath,
  onRemoveNode,
}: {
  menu: NodeMenuState | null;
  onClose: () => void;
  seedCount?: number;
  onToggleSeed?: (node: NodeMenuTarget) => void;
  onReplaceSeed?: (node: { entityType: EntityType; discogsId: number; name: string }) => void;
  onSetStop?: (node: { entityType: EntityType; discogsId: number; name: string }, index: 0 | 1) => void;
  onExploreNode?: (node: { entityType: EntityType; discogsId: number; name: string }) => void;
  onStartPath?: (node: { entityType: EntityType; discogsId: number; name: string }) => void;
  onRemoveNode?: (node: NodeMenuTarget) => void;
}) {
  return (
    <Popover
      open={menu != null}
      onClose={onClose}
      className="context-menu"
      role="menu"
      style={menu ? { left: menu.left, top: menu.top } : undefined}
    >
      {menu && (
        <>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              void navigator.clipboard.writeText(menu.name);
              onClose();
            }}
          >
            Copy text
          </button>
          {onExploreNode && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onExploreNode({
                  entityType: menu.entityType,
                  discogsId: menu.discogsId,
                  name: menu.name,
                });
                onClose();
              }}
            >
              Explore this node
            </button>
          )}
          {onToggleSeed && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onToggleSeed({
                  entityType: menu.entityType,
                  discogsId: menu.discogsId,
                  name: menu.name,
                  seed: menu.seed,
                });
                onClose();
              }}
            >
              {menu.seed ? "Remove seed" : "Add seed"}
            </button>
          )}
          {onReplaceSeed && !menu.seed && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onReplaceSeed({
                  entityType: menu.entityType,
                  discogsId: menu.discogsId,
                  name: menu.name,
                });
                onClose();
              }}
            >
              {seedCount > 1 ? "Replace seeds" : "Replace seed"}
            </button>
          )}
          {onSetStop &&
            ([0, 1] as const).map((index) => (
              <button
                key={index}
                type="button"
                role="menuitem"
                onClick={() => {
                  onSetStop(
                    {
                      entityType: menu.entityType,
                      discogsId: menu.discogsId,
                      name: menu.name,
                    },
                    index,
                  );
                  onClose();
                }}
              >
                {index === 0 ? "Set A" : "Set B"}
              </button>
            ))}
          {onStartPath && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onStartPath({
                  entityType: menu.entityType,
                  discogsId: menu.discogsId,
                  name: menu.name,
                });
                onClose();
              }}
            >
              Start path from here
            </button>
          )}
          {onRemoveNode && !menu.seed && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onRemoveNode({
                  entityType: menu.entityType,
                  discogsId: menu.discogsId,
                  name: menu.name,
                  seed: menu.seed,
                });
                onClose();
              }}
            >
              Remove node
            </button>
          )}
        </>
      )}
    </Popover>
  );
}

function menuHeight(flags: MenuFlags): number {
  const items =
    1 +
    (flags.explore ? 1 : 0) +
    (flags.seed ? 1 : 0) +
    (flags.replace ? 1 : 0) +
    (flags.stops ? 2 : 0) +
    (flags.path ? 1 : 0) +
    (flags.remove ? 1 : 0);
  return items * 32;
}

function menuPosition(x: number, y: number, height = 64) {
  const width = 196;
  const margin = 8;
  return {
    left: Math.max(margin, Math.min(x, window.innerWidth - width - margin)),
    top: Math.max(margin, Math.min(y, window.innerHeight - height - margin)),
  };
}

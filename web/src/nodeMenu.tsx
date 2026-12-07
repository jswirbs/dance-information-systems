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
  explore: boolean;
  path: boolean;
};

export function placeNodeMenu(target: NodeMenuTarget, x: number, y: number, flags: MenuFlags): NodeMenuState {
  return {
    ...target,
    ...menuPosition(x, y, menuHeight(flags.seed, flags.replace, flags.explore, flags.path)),
  };
}

export function NodeContextMenu({
  menu,
  onClose,
  seedCount = 0,
  onToggleSeed,
  onReplaceSeed,
  onExploreNode,
  onStartPath,
}: {
  menu: NodeMenuState | null;
  onClose: () => void;
  seedCount?: number;
  onToggleSeed?: (node: NodeMenuTarget) => void;
  onReplaceSeed?: (node: { entityType: EntityType; discogsId: number; name: string }) => void;
  onExploreNode?: (node: { entityType: EntityType; discogsId: number; name: string }) => void;
  onStartPath?: (node: { entityType: EntityType; discogsId: number; name: string }) => void;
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
        </>
      )}
    </Popover>
  );
}

function menuHeight(seedAction: boolean, replaceAction: boolean, exploreAction: boolean, startPathAction: boolean): number {
  const items = 1 + (exploreAction ? 1 : 0) + (seedAction ? 1 : 0) + (replaceAction ? 1 : 0) + (startPathAction ? 1 : 0);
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

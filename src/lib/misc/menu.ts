import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

type MenuItem = PopupMenu.PopupBaseMenuItem | PopupMenu.PopupMenuSection;

/**
 * PopupMenuBase.addMenuItem() connects a menu and each section or submenu in it to one another, and the shell's signal
 * tracker keeps those connections until they are disconnected. Neither end is an actor, so destroying them disconnects
 * nothing: the tracker keeps the destroyed menu alive, with every actor and texture in it.
 */
function untrack(parent: PopupMenu.PopupMenuBase, item: MenuItem): void {
	if (item instanceof PopupMenu.PopupMenuSection) {
		parent.disconnectObject(item);
		item.disconnectObject(parent);
		item._getMenuItems().forEach((child) => untrack(item, child));
	} else if (item instanceof PopupMenu.PopupSubMenuMenuItem) {
		item.menu.disconnectObject(parent);
		item.menu._getMenuItems().forEach((child) => untrack(item.menu, child));
	}
}

/** Destroys an item of a menu, sections and submenus included */
export function destroyMenuItem(parent: PopupMenu.PopupMenuBase, item: MenuItem): void {
	untrack(parent, item);
	item.destroy();
}

/** Destroys a menu, sections and submenus included */
export function destroyMenu(menu: PopupMenu.PopupMenuBase): void {
	menu._getMenuItems().forEach((item) => untrack(menu, item));
	menu.destroy();
}

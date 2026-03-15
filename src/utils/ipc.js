let _win = null;

function setMainWindow(win) {
    _win = win;
}

function sendToRenderer(channel, ...args) {
    if (_win && !_win.isDestroyed()) {
        _win.webContents.send(channel, ...args);
    }
}

module.exports = { setMainWindow, sendToRenderer };

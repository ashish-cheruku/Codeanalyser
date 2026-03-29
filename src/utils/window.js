const { BrowserWindow, screen, session, desktopCapturer } = require('electron');
const path = require('path');

function createWindow() {
    const { width: sw } = screen.getPrimaryDisplay().workAreaSize;
    const W = 920;
    const H = 720;

    const win = new BrowserWindow({
        width: W,
        height: H,
        x: Math.floor((sw - W) / 2),
        y: 0,
        frame: false,
        transparent: true,
        hasShadow: false,
        alwaysOnTop: true,
        resizable: true,
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false,
            backgroundThrottling: false,
            enableBlinkFeatures: 'GetDisplayMedia',
            webSecurity: true,
        },
        backgroundColor: '#00000000',
    });

    // Allow loopback audio capture for display media (system audio on Windows/Linux)
    session.defaultSession.setDisplayMediaRequestHandler(
        (request, callback) => {
            desktopCapturer.getSources({ types: ['screen'] }).then(sources => {
                callback({ video: sources[0], audio: 'loopback' });
            });
        },
        { useSystemPicker: true }
    );

    win.setContentProtection(true);
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

    if (process.platform === 'darwin') {
        try { win.setHiddenInMissionControl(true); } catch (_) {}
    }

    if (process.platform === 'win32') {
        win.setAlwaysOnTop(true, 'screen-saver', 1);
        try { win.setSkipTaskbar(true); } catch (_) {}
    }

    win.loadFile(path.join(__dirname, '../index.html'));
    return win;
}

function setStealthMode(win, enabled) {
    win.setContentProtection(enabled);
    if (process.platform === 'darwin') {
        try { win.setHiddenInMissionControl(enabled); } catch (_) {}
    }
}

module.exports = { createWindow, setStealthMode };

import React, { Suspense, lazy, useEffect, useState } from 'react';
import { autopilotService } from './services/autopilotService';
import { RobotProvider, useRobot } from './context/RobotContext';
import { Navbar } from './components/Navbar';
import { TabNavigation } from './components/TabNavigation';
import { HUDView } from './components/HUDView';
import type { RemoteLink } from './services/remoteClient';
import { robotCamBroadcaster, fleetWatcher } from './services/robotCamLink';
import { robotCall, operatorCalls } from './services/voiceCall';
import { navigationService } from './services/navigationService';
import { camLinkSettings } from './services/camLinkSettings';

const GoogleMapsPatrolView = lazy(() =>
  import('./components/GoogleMapsPatrolView').then((m) => ({ default: m.GoogleMapsPatrolView }))
);
const SettingsView = lazy(() => import('./components/SettingsView').then((m) => ({ default: m.SettingsView })));
const AdminLoginModal = lazy(() => import('./components/AdminLoginModal').then((m) => ({ default: m.AdminLoginModal })));
const AdminPanelView = lazy(() => import('./components/AdminPanelView').then((m) => ({ default: m.AdminPanelView })));
const ESP32RemoteView = lazy(() => import('./components/ESP32RemoteView').then((m) => ({ default: m.ESP32RemoteView })));
const VRControlView = lazy(() => import('./components/VRControlView').then((m) => ({ default: m.VRControlView })));

const ViewLoading: React.FC = () => (
  <div className="flex-1 flex items-center justify-center text-slate-500 font-mono text-xs">Yuklanmoqda…</div>
);

if (import.meta.env.DEV) {
  (window as unknown as { __qalqon: unknown }).__qalqon = {
    robotCamBroadcaster,
    fleetWatcher,
    navigationService,
    autopilotService,
    robotCall,
    operatorCalls
  };
}

/** Robot holatidan (batareya, buyruq, sirena) telemetriyaga: navigatsiya esa navigationService dan to'g'ridan-to'g'ri */
const RobotTelemetryBridge: React.FC = () => {
  const { battery, lastCommand, sirenTone } = useRobot();
  useEffect(() => {
    robotCamBroadcaster.setTelemetryExtra({
      battery: battery ? { v: battery.voltage, pct: battery.percentage } : undefined,
      cmd: lastCommand,
      siren: sirenTone
    });
  }, [battery, lastCommand, sirenTone]);
  return null;
};

const MainContent: React.FC = () => {
  const { activeTab } = useRobot();
  const [isRobot, setIsRobot] = useState(() => camLinkSettings.get().role === 'robot');
  useEffect(() => camLinkSettings.subscribe((s) => setIsRobot(s.role === 'robot')), []);

  return (
    <main className="flex-1 flex flex-col overflow-hidden relative">
      {isRobot ? (
        <div className={activeTab === 'hud' ? 'contents' : 'hidden'} aria-hidden={activeTab !== 'hud'}>
          <HUDView />
        </div>
      ) : (
        activeTab === 'hud' && <HUDView />
      )}
      <Suspense fallback={<ViewLoading />}>
        {activeTab === 'maps' && <GoogleMapsPatrolView />}
        {activeTab === 'settings' && <SettingsView />}
      </Suspense>
    </main>
  );
};

const AppShell: React.FC = () => {
  useEffect(() => {
    const apply = (s: ReturnType<typeof camLinkSettings.get>) => {
      robotCamBroadcaster.stop();
      fleetWatcher.stop();
      robotCall.stop();
      operatorCalls.stop();
      if (s.role === 'robot') {
        void robotCamBroadcaster.start();
        void robotCall.start().catch(() => {});
      } else {
        void fleetWatcher.start();
        void operatorCalls.start().catch(() => {});
      }
    };
    apply(camLinkSettings.get());
    const unsub = camLinkSettings.subscribe(apply);
    return () => {
      unsub();
      robotCamBroadcaster.stop();
      fleetWatcher.stop();
      robotCall.stop();
      operatorCalls.stop();
    };
  }, []);

  const [adminLoginOpen, setAdminLoginOpen] = useState(() => window.location.hash === '#admin');
  const [adminLink, setAdminLink] = useState<RemoteLink | null>(null);
  const [controllerOpen, setControllerOpen] = useState(() =>
    ['#controller', '#esp32', '#remote'].includes(window.location.hash)
  );
  const [vrOpen, setVrOpen] = useState(() => window.location.hash === '#vr');

  useEffect(() => {
    const handleHash = () => {
      if (['#controller', '#esp32', '#remote'].includes(window.location.hash)) {
        setControllerOpen(true);
      } else if (window.location.hash === '#vr') {
        setVrOpen(true);
      } else if (window.location.hash === '#admin') {
        setAdminLoginOpen(true);
      }
    };
    window.addEventListener('hashchange', handleHash);
    return () => window.removeEventListener('hashchange', handleHash);
  }, []);

  if (vrOpen) {
    return (
      <Suspense fallback={<ViewLoading />}>
        <VRControlView
          onExit={() => {
            setVrOpen(false);
            history.replaceState(null, '', `${window.location.pathname}#hud`);
          }}
        />
      </Suspense>
    );
  }

  if (controllerOpen) {
    return (
      <Suspense fallback={<ViewLoading />}>
        <ESP32RemoteView
          onExit={() => {
            setControllerOpen(false);
            if (['#controller', '#esp32', '#remote'].includes(window.location.hash)) {
              history.replaceState(null, '', window.location.pathname);
            }
          }}
        />
      </Suspense>
    );
  }

  if (adminLink) {
    return (
      <Suspense fallback={<ViewLoading />}>
        <AdminPanelView link={adminLink} onExit={() => setAdminLink(null)} />
      </Suspense>
    );
  }

  return (
    <div className="flex flex-col app-viewport bg-tactical-950 text-slate-100 overflow-hidden font-sans select-none">
      <Navbar
        onOpenController={() => setControllerOpen(true)}
        onOpenVR={() => {
          history.replaceState(null, '', `${window.location.pathname}#vr`);
          setVrOpen(true);
        }}
        onOpenAdmin={() => setAdminLoginOpen(true)}
      />
      <MainContent />
      <TabNavigation />
      {adminLoginOpen && (
        <Suspense fallback={null}>
          <AdminLoginModal
            onClose={() => setAdminLoginOpen(false)}
            onConnected={(link) => {
              setAdminLoginOpen(false);
              setAdminLink(link);
            }}
          />
        </Suspense>
      )}
    </div>
  );
};

export function App() {
  return (
    <RobotProvider>
      <RobotTelemetryBridge />
      <AppShell />
    </RobotProvider>
  );
}

export default App;

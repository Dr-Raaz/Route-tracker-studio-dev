import React, { useState } from 'react';
import {
  ArrowLeft, ArrowUpRight, AudioLines, Check, ChevronRight, CirclePlus,
  Compass, Heart, MapPin, MessageCircle, MoreHorizontal, Phone, Search,
  Send, Settings2, ShieldCheck, Sparkles, UserPlus, Users, Video,
  X,
} from 'lucide-react';

type DemoTab = 'chat' | 'friends' | 'profile';
type DemoDesign = 'design-1' | 'design-2' | 'design-3';
import { design3BackgroundOptions, design3SurfaceOptions } from './design3Theme';

const conversations = [
  { id: 'maya', name: 'Maya Chen', initials: 'MC', color: 'violet', message: 'That sunset route was unreal ✨', time: '2m', unread: 2, online: true },
  { id: 'alex', name: 'Alex Morgan', initials: 'AM', color: 'blue', message: 'Sent you the GPX file', time: '18m', unread: 0, online: true },
  { id: 'noah', name: 'Noah Williams', initials: 'NW', color: 'orange', message: 'Are we still on for Sunday?', time: '1h', unread: 0, online: false },
];

const friends = [
  { id: 'maya', name: 'Maya Chen', handle: '@mayarides', initials: 'MC', color: 'violet', status: 'Exploring downtown', distance: '1.2 km away', online: true, mutual: 8 },
  { id: 'alex', name: 'Alex Morgan', handle: '@alexm', initials: 'AM', color: 'blue', status: 'On a cycling route', distance: '3.8 km away', online: true, mutual: 12 },
  { id: 'noah', name: 'Noah Williams', handle: '@noahw', initials: 'NW', color: 'orange', status: 'Last active 24m ago', distance: 'Location hidden', online: false, mutual: 4 },
];

const Avatar: React.FC<{ initials: string; color: string; size?: 'sm' | 'md' | 'lg' | 'xl' }> = ({ initials, color, size = 'md' }) => (
  <div className={`wayline-3d-avatar wayline-3d-avatar--${color} wayline-3d-avatar--${size}`}>
    <span>{initials}</span>
    <i />
  </div>
);

export const Wayline3DDesignDemo: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const [tab, setTab] = useState<DemoTab>('chat');
  const [design, setDesign] = useState<DemoDesign>('design-1');
  const [design3Background, setDesign3Background] = useState('porcelain');
  const [design3Surface, setDesign3Surface] = useState('ivory');
  const [selectedChat, setSelectedChat] = useState('maya');
  const [message, setMessage] = useState('');
  const [liked, setLiked] = useState(false);
  const activeConversation = conversations.find((item) => item.id === selectedChat) ?? conversations[0];

  return (
    <div className="wayline-3d-demo fixed inset-0 z-[100] overflow-y-auto" data-design={design} data-design3-background={design3Background} data-design3-surface={design3Surface} data-testid="wayline-3d-design-demo">
      <div className="wayline-3d-noise" aria-hidden="true" />
      <div className="relative mx-auto min-h-dvh w-full max-w-6xl px-4 pb-8 pt-4 sm:px-6 lg:px-8">
        <header className="relative z-10 flex items-center justify-between gap-3">
          <button type="button" onClick={onClose} className="wayline-3d-quiet-button">
            <ArrowLeft size={17} /><span>Back to Wayline</span>
          </button>
          <div className="wayline-3d-brand"><span className="wayline-3d-brand-mark"><Compass size={17} /></span><span>WAYLINE</span><span className="wayline-3d-lab-tag">3D LAB</span></div>
          <span className="hidden rounded-full border border-emerald-300/20 bg-emerald-300/10 px-3 py-1.5 text-[10px] font-semibold tracking-wider text-emerald-200 sm:inline-flex">CONCEPT PREVIEW</span>
        </header>

        <section className="relative z-10 mx-auto mt-7 max-w-3xl text-center sm:mt-10">
          <div className="wayline-3d-eyebrow"><Sparkles size={12} /> A NEW DIMENSION OF CONNECTION</div>
          <h1 className="mt-3 text-3xl font-semibold tracking-[-0.045em] text-white sm:text-5xl">Your people. <span className="wayline-3d-gradient-text">Your journeys.</span></h1>
          <p className="mx-auto mt-3 max-w-xl text-sm leading-6 text-slate-400 sm:text-base">Explore a spatial visual direction for the social side of Wayline GPS.</p>
        </section>

        <section className="wayline-3d-design-picker relative z-10 mx-auto mt-6 flex max-w-md flex-wrap items-center justify-center gap-2" aria-label="Design collection">
          <span className="wayline-3d-picker-label">DESIGN COLLECTION</span>
          <button type="button" onClick={() => setDesign('design-1')} aria-pressed={design === 'design-1'} className={`wayline-3d-design-option ${design === 'design-1' ? 'is-active' : ''}`}>
            <span className="wayline-3d-design-swatch wayline-3d-design-swatch--one" />Design-1 <small>Midnight</small>
          </button>
          <button type="button" onClick={() => setDesign('design-2')} aria-pressed={design === 'design-2'} className={`wayline-3d-design-option ${design === 'design-2' ? 'is-active' : ''}`}>
            <span className="wayline-3d-design-swatch wayline-3d-design-swatch--two" />Design-2 <small>Sand &amp; cocoa</small>
          </button>
          <button type="button" onClick={() => setDesign('design-3')} aria-pressed={design === 'design-3'} className={`wayline-3d-design-option ${design === 'design-3' ? 'is-active' : ''}`}>
            <span className="wayline-3d-design-swatch wayline-3d-design-swatch--three" />Design-3 <small>Soft neumorphism</small>
          </button>
        </section>

        {design === 'design-3' && (
          <section className="wayline-3d-theme-controls relative z-10 mx-auto mt-4 flex max-w-2xl flex-wrap items-center justify-center gap-3" aria-label="Design-3 theme colours">
            <div className="wayline-3d-tone-group">
              <span className="wayline-3d-tone-label">BACKGROUND</span>
              {design3BackgroundOptions.map((option) => (
                <button key={option.id} type="button" title={option.label} aria-label={`Background ${option.label}`} aria-pressed={design3Background === option.id} onClick={() => setDesign3Background(option.id)} className={`wayline-3d-tone-swatch ${design3Background === option.id ? 'is-active' : ''}`} style={{ backgroundColor: option.swatch }} />
              ))}
            </div>
            <div className="wayline-3d-tone-group">
              <span className="wayline-3d-tone-label">FOREGROUND</span>
              {design3SurfaceOptions.map((option) => (
                <button key={option.id} type="button" title={option.label} aria-label={`Foreground ${option.label}`} aria-pressed={design3Surface === option.id} onClick={() => setDesign3Surface(option.id)} className={`wayline-3d-tone-swatch ${design3Surface === option.id ? 'is-active' : ''}`} style={{ backgroundColor: option.swatch }} />
              ))}
            </div>
          </section>
        )}

        <nav className="wayline-3d-tabs relative z-10 mx-auto mt-7 flex max-w-md gap-1 rounded-2xl p-1" aria-label="Demo sections">
          {([
            ['chat', MessageCircle, 'Messages'],
            ['friends', Users, 'Friends'],
            ['profile', UserPlus, 'Profile'],
          ] as const).map(([id, Icon, label]) => (
            <button key={id} type="button" onClick={() => setTab(id)} aria-pressed={tab === id} className={`wayline-3d-tab ${tab === id ? 'is-active' : ''}`}>
              <Icon size={15} /><span>{label}</span>
            </button>
          ))}
        </nav>

        <main className="relative z-10 mx-auto mt-5 max-w-5xl">
          {tab === 'chat' && (
            <div className="grid gap-4 lg:grid-cols-[0.88fr_1.12fr]">
              <section className="wayline-3d-panel p-4 sm:p-5">
                <div className="flex items-center justify-between">
                  <div><p className="text-xs font-medium text-slate-400">YOUR SPACE</p><h2 className="mt-1 text-xl font-semibold text-white">Messages <span className="text-sm font-normal text-slate-500">03</span></h2></div>
                  <button type="button" className="wayline-3d-icon-button" aria-label="New message"><CirclePlus size={18} /></button>
                </div>
                <label className="wayline-3d-search mt-5"><Search size={15} /><input aria-label="Search demo conversations" placeholder="Search conversations" /></label>
                <div className="mt-4 space-y-2">
                  {conversations.map((item) => (
                    <button key={item.id} type="button" onClick={() => setSelectedChat(item.id)} className={`wayline-3d-conversation ${selectedChat === item.id ? 'is-selected' : ''}`}>
                      <span className="relative"><Avatar initials={item.initials} color={item.color} size="md" />{item.online && <i className="wayline-3d-online-dot" />}</span>
                      <span className="min-w-0 flex-1 text-left"><span className="block truncate text-sm font-semibold text-white">{item.name}</span><span className="mt-1 block truncate text-xs text-slate-400">{item.message}</span></span>
                      <span className="flex flex-col items-end gap-2"><span className="text-[10px] text-slate-500">{item.time}</span>{item.unread > 0 && <span className="wayline-3d-unread">{item.unread}</span>}</span>
                    </button>
                  ))}
                </div>
                <div className="wayline-3d-mini-note mt-5"><ShieldCheck size={15} /><span>Location sharing stays private until you choose to share.</span></div>
              </section>

              <section className="wayline-3d-chat-window p-4 sm:p-5">
                <div className="flex items-center justify-between border-b border-white/[0.08] pb-4">
                  <div className="flex min-w-0 items-center gap-3"><Avatar initials={activeConversation.initials} color={activeConversation.color} size="lg" /><div className="min-w-0"><h2 className="truncate text-sm font-semibold text-white">{activeConversation.name}</h2><p className="mt-0.5 flex items-center gap-1.5 text-[11px] text-emerald-300"><i className="h-1.5 w-1.5 rounded-full bg-emerald-300" /> Active now · Demo chat</p></div></div>
                  <div className="flex gap-1"><button className="wayline-3d-icon-button" aria-label="Voice call"><Phone size={16} /></button><button className="wayline-3d-icon-button" aria-label="Video call"><Video size={16} /></button><button className="wayline-3d-icon-button" aria-label="More options"><MoreHorizontal size={17} /></button></div>
                </div>
                <div className="wayline-3d-message-area">
                  <div className="my-2 text-center text-[10px] tracking-wider text-slate-500">TODAY · 6:42 PM</div>
                  <div className="flex items-end gap-2"><Avatar initials={activeConversation.initials} color={activeConversation.color} size="sm" /><div className="wayline-3d-bubble wayline-3d-bubble--received"><p>Just found a beautiful route by the river. You would love this view.</p><span>6:42 PM</span></div></div>
                  <div className="ml-auto mt-4 max-w-[84%]"><div className="wayline-3d-bubble wayline-3d-bubble--sent"><p>That looks incredible! Send me the location 🌄</p><span>6:44 PM <Check size={11} /></span></div></div>
                  <div className="mt-4 flex items-end gap-2"><Avatar initials={activeConversation.initials} color={activeConversation.color} size="sm" /><div className="wayline-3d-bubble wayline-3d-bubble--received"><p>Sending it now. Let's go this weekend!</p><span>6:45 PM</span></div></div>
                  <div className="wayline-3d-location-card mt-5">
                    <div className="wayline-3d-map-art"><span className="wayline-3d-map-path" /><span className="wayline-3d-map-pin"><MapPin size={16} /></span><span className="wayline-3d-map-label">RIVER LOOP</span></div>
                    <div className="flex items-center justify-between gap-3 p-3"><div><p className="text-xs font-semibold text-white">Riverside discovery</p><p className="mt-1 text-[10px] text-slate-400">4.8 km · Shared route preview</p></div><button type="button" className="wayline-3d-round-action" aria-label="Open route preview"><ArrowUpRight size={16} /></button></div>
                  </div>
                </div>
                <form className="wayline-3d-composer mt-3" onSubmit={(event) => { event.preventDefault(); if (message.trim()) setMessage(''); }}>
                  <button type="button" className="wayline-3d-icon-button" aria-label="Add attachment"><CirclePlus size={18} /></button>
                  <input value={message} onChange={(event) => setMessage(event.target.value)} placeholder="Write a message…" aria-label="Demo message input" />
                  <button type="button" className="wayline-3d-icon-button hidden sm:inline-flex" aria-label="Voice message"><AudioLines size={17} /></button>
                  <button type="submit" className="wayline-3d-send-button" aria-label="Send demo message"><Send size={15} /></button>
                </form>
                <p className="mt-2 text-center text-[9px] text-slate-600">Interactive visual mockup · Messages are not sent</p>
              </section>
            </div>
          )}

          {tab === 'friends' && (
            <section className="wayline-3d-panel p-4 sm:p-6">
              <div className="flex flex-wrap items-end justify-between gap-3"><div><p className="text-xs font-medium text-slate-400">YOUR COMMUNITY</p><h2 className="mt-1 text-2xl font-semibold tracking-tight text-white">People you move with</h2><p className="mt-1 text-xs text-slate-400">A closer look at your connected circle.</p></div><button type="button" className="wayline-3d-primary-button"><UserPlus size={15} /> Add friend</button></div>
              <div className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {friends.map((friend, index) => (
                  <article key={friend.id} className={`wayline-3d-friend-card wayline-3d-friend-card--${index + 1}`}>
                    <div className="wayline-3d-orbit" aria-hidden="true" />
                    <div className="relative flex items-start justify-between"><span className="rounded-full border border-white/10 bg-white/[0.06] px-2.5 py-1 text-[9px] font-semibold tracking-wider text-slate-300">{friend.online ? 'ONLINE' : 'OFFLINE'}</span><button type="button" className="text-slate-500" aria-label={`More about ${friend.name}`}><MoreHorizontal size={18} /></button></div>
                    <div className="relative mx-auto mt-5 flex w-fit"><div className="wayline-3d-avatar-halo"><Avatar initials={friend.initials} color={friend.color} size="xl" /></div>{friend.online && <span className="absolute bottom-1 right-1 h-3.5 w-3.5 rounded-full border-[3px] border-[#111c31] bg-emerald-300 shadow-[0_0_16px_rgba(110,231,183,.75)]" />}</div>
                    <div className="relative mt-4 text-center"><h3 className="text-base font-semibold text-white">{friend.name}</h3><p className="mt-1 text-xs text-slate-400">{friend.handle}</p><p className="mt-3 min-h-8 text-[11px] leading-4 text-slate-300">{friend.status}</p></div>
                    <div className="relative mt-4 flex items-center justify-center gap-1.5 text-[10px] text-slate-500"><MapPin size={12} />{friend.distance}</div>
                    <div className="relative mt-4 grid grid-cols-2 gap-2"><button type="button" className="wayline-3d-secondary-button"><MessageCircle size={13} /> Message</button><button type="button" className="wayline-3d-primary-button justify-center"><Heart size={13} /> Connect</button></div>
                    <p className="relative mt-3 text-center text-[9px] text-slate-600">{friend.mutual} mutual friends</p>
                  </article>
                ))}
              </div>
              <p className="mt-4 text-center text-[10px] text-slate-500">Sample profiles and statuses · No real location data</p>
            </section>
          )}

          {tab === 'profile' && (
            <div className="grid gap-4 lg:grid-cols-[0.9fr_1.1fr]">
              <section className="wayline-3d-profile-hero p-5 sm:p-7">
                <div className="wayline-3d-profile-glow" aria-hidden="true" />
                <div className="relative flex items-center justify-between"><span className="wayline-3d-eyebrow"><Sparkles size={11} /> WAYLINE EXPLORER</span><button type="button" className="wayline-3d-icon-button" aria-label="Profile settings"><Settings2 size={17} /></button></div>
                <div className="relative mx-auto mt-8 flex w-fit"><div className="wayline-3d-profile-ring"><div className="wayline-3d-profile-avatar">R<span>✦</span></div></div><span className="wayline-3d-profile-orbit-dot" /></div>
                <div className="relative mt-5 text-center"><h2 className="text-2xl font-semibold tracking-tight text-white">River Explorer</h2><p className="mt-1 text-sm text-slate-400">@river.explorer</p><p className="mx-auto mt-4 max-w-xs text-xs leading-5 text-slate-300">Finding new roads, quiet trails and unforgettable views.</p><div className="mt-5 flex justify-center gap-2"><span className="wayline-3d-chip"><MapPin size={11} /> Portland, OR</span><span className="wayline-3d-chip"><ShieldCheck size={11} /> Verified</span></div></div>
                <button type="button" className="wayline-3d-profile-edit mt-7 w-full">Edit profile <ChevronRight size={15} /></button>
              </section>
              <section className="space-y-4">
                <div className="wayline-3d-panel p-4 sm:p-5"><div className="flex items-center justify-between"><div><p className="text-xs font-medium text-slate-400">YOUR FOOTPRINT</p><h3 className="mt-1 text-lg font-semibold text-white">Journey highlights</h3></div><Compass className="text-cyan-200" size={20} /></div>
                  <div className="mt-5 grid grid-cols-3 gap-2"><div className="wayline-3d-stat"><span>42</span><small>JOURNEYS</small></div><div className="wayline-3d-stat"><span>186</span><small>KILOMETERS</small></div><div className="wayline-3d-stat"><span>18h</span><small>ON THE MOVE</small></div></div>
                </div>
                <div className="wayline-3d-panel p-4 sm:p-5"><div className="flex items-center justify-between"><div><p className="text-xs font-medium text-slate-400">RECENT ACTIVITY</p><h3 className="mt-1 text-lg font-semibold text-white">Your latest story</h3></div><button type="button" className="text-xs text-cyan-200">See all</button></div>
                  <div className="wayline-3d-activity-art mt-4"><div className="wayline-3d-activity-route" /><span className="wayline-3d-activity-pin"><MapPin size={15} /></span><span className="absolute bottom-3 left-3 rounded-full border border-white/15 bg-slate-950/55 px-2.5 py-1 text-[9px] font-semibold tracking-wider text-white backdrop-blur">WEEKEND ESCAPE</span></div>
                  <div className="mt-3 flex items-center justify-between"><div><p className="text-sm font-semibold text-white">Forest ridge loop</p><p className="mt-1 text-[10px] text-slate-400">Yesterday · 8.6 km · 1h 42m</p></div><button type="button" onClick={() => setLiked((value) => !value)} aria-label={liked ? 'Unlike journey' : 'Like journey'} className={`wayline-3d-like-button ${liked ? 'is-liked' : ''}`}><Heart size={16} fill={liked ? 'currentColor' : 'none'} /></button></div>
                </div>
                <div className="wayline-3d-panel flex items-center gap-3 p-4"><div className="wayline-3d-security-icon"><ShieldCheck size={18} /></div><div className="min-w-0 flex-1"><p className="text-sm font-semibold text-white">Your privacy, your choice</p><p className="mt-1 text-[10px] leading-4 text-slate-400">You decide when and with whom your live location is shared.</p></div><ChevronRight className="text-slate-500" size={17} /></div>
              </section>
            </div>
          )}
        </main>
        <footer className="relative z-10 mx-auto mt-7 flex max-w-5xl items-center justify-center gap-2 text-[10px] tracking-wide text-slate-600"><Sparkles size={11} /> VISUAL EXPERIMENT · SAMPLE CONTENT ONLY · NOT CONNECTED TO YOUR ACCOUNT</footer>
      </div>
    </div>
  );
};

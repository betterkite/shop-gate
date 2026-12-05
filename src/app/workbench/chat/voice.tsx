'use client';

import { useEffect, useRef, useState } from 'react';
import { Mic, Square, Volume2 } from 'lucide-react';
import { button } from './view';

type Results = ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>;
interface Recognition {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((event: { resultIndex: number; results: Results }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type SpeechWindow = Window & {
  SpeechRecognition?: new () => Recognition;
  webkitSpeechRecognition?: new () => Recognition;
};
function recognitionConstructor() {
  const w = window as SpeechWindow;
  return w.SpeechRecognition ?? w.webkitSpeechRecognition;
}

export function Dictate({ disabled, append }: { disabled: boolean; append: (text: string) => void }) {
  const current = useRef<Recognition | null>(null);
  const [available, setAvailable] = useState(false);
  const [listening, setListening] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    setAvailable(Boolean(recognitionConstructor()));
    return () => {
      const r = current.current;
      if (r) {
        r.onend = r.onerror = r.onresult = null;
        r.abort();
      }
    };
  }, []);
  useEffect(() => {
    if (disabled) current.current?.abort();
  }, [disabled]);
  function toggle() {
    if (current.current) {
      current.current.stop();
      return;
    }
    const Ctor = recognitionConstructor();
    if (!Ctor) return;
    const r = new Ctor();
    current.current = r;
    r.lang = 'zh-CN';
    r.interimResults = false;
    r.continuous = false;
    setMessage('');
    r.onresult = (e) => {
      if (current.current !== r) return;
      const text = Array.from(e.results)
        .slice(e.resultIndex)
        .filter((v) => v.isFinal)
        .map((v) => v[0].transcript)
        .join('');
      if (text.trim()) append(text.trim());
    };
    r.onend = () => {
      current.current = null;
      setListening(false);
    };
    r.onerror = (e) => {
      setMessage(
        e.error === 'not-allowed'
          ? '麦克风访问被拒绝，可在浏览器设置中允许。'
          : e.error === 'no-speech'
            ? '没有听到声音，请重试。'
            : '听写未完成，可继续键入。',
      );
    };
    try {
      r.start();
      setListening(true);
    } catch {
      current.current = null;
      setMessage('无法启动麦克风。');
    }
  }
  if (!available) return null;
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <button type="button" disabled={disabled} className={button} aria-pressed={listening} onClick={toggle}>
        {listening ? <Square size={14} /> : <Mic size={14} />}
        {listening ? '停止听写' : '浏览器听写'}
      </button>
      {message && (
        <span role="status" className="text-xs text-muted-foreground">
          {message}
        </span>
      )}
    </span>
  );
}

export function ReadAloud({ text }: { text: string }) {
  const [available, setAvailable] = useState(false);
  const [active, setActive] = useState(false);
  const [error, setError] = useState('');
  const line = useRef<SpeechSynthesisUtterance | null>(null);
  useEffect(() => {
    setAvailable('speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined');
    function release() {
      if (line.current) {
        line.current = null;
        setActive(false);
      }
    }
    window.addEventListener('shopgate:read-aloud', release);
    return () => {
      window.removeEventListener('shopgate:read-aloud', release);
      if (line.current) {
        line.current = null;
        window.speechSynthesis.cancel();
      }
    };
  }, []);
  function toggle() {
    const stop = Boolean(line.current);
    window.dispatchEvent(new Event('shopgate:read-aloud'));
    window.speechSynthesis.cancel();
    if (stop) return;
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = 'zh-CN';
    line.current = utterance;
    const finish = () => {
      if (line.current === utterance) {
        line.current = null;
        setActive(false);
      }
    };
    utterance.onend = finish;
    utterance.onerror = () => {
      if (line.current === utterance) setError('当前设备未能播放朗读。');
      finish();
    };
    setActive(true);
    setError('');
    window.speechSynthesis.speak(utterance);
  }
  if (!available) return null;
  return (
    <>
      <button
        type="button"
        onClick={toggle}
        aria-pressed={active}
        className="inline-flex items-center gap-1 text-primary"
      >
        <Volume2 size={14} />
        {active ? '停止朗读' : '朗读回复'}
      </button>
      {error && <span role="status">{error}</span>}
    </>
  );
}

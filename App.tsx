
import React, { useState, useRef, useEffect, useCallback } from 'react';
// Fix: Removed LiveSession as it is not an exported member of '@google/genai'.
import { GoogleGenAI, Modality, FunctionDeclaration, Type, LiveServerMessage, Blob as GenAI_Blob } from '@google/genai';
import { AppState, Coordinates } from './types';
import { encode, decode, decodeAudioData } from './utils/audioUtils';
import { blobToBase64 } from './utils/imageUtils';
import { MicrophoneIcon, CloseIcon } from './components/icons';

const API_KEY = process.env.API_KEY;

const App: React.FC = () => {
    const [appState, setAppState] = useState<AppState>(AppState.IDLE);
    const [error, setError] = useState<string | null>(null);
    const [userLocation, setUserLocation] = useState<Coordinates | null>(null);
    const [transcript, setTranscript] = useState<string>('');
    const [generatedImage, setGeneratedImage] = useState<string | null>(null);

    const videoRef = useRef<HTMLVideoElement>(null);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    
    // Fix: Changed LiveSession to any as it is not an exported type.
    const sessionPromiseRef = useRef<Promise<any> | null>(null);
    const inputAudioContextRef = useRef<AudioContext | null>(null);
    const outputAudioContextRef = useRef<AudioContext | null>(null);
    const scriptProcessorRef = useRef<ScriptProcessorNode | null>(null);
    const mediaStreamSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
    const nextAudioStartTimeRef = useRef<number>(0);
    const audioSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());

    const ai = useRef<GoogleGenAI | null>(null);

    useEffect(() => {
        if (API_KEY) {
            ai.current = new GoogleGenAI({ apiKey: API_KEY });
        }
    }, []);

    const captureFrameAsBase64 = useCallback((): Promise<string> => {
        return new Promise((resolve, reject) => {
            if (videoRef.current && canvasRef.current) {
                const video = videoRef.current;
                const canvas = canvasRef.current;
                canvas.width = video.videoWidth;
                canvas.height = video.videoHeight;
                const context = canvas.getContext('2d');
                if (context) {
                    context.drawImage(video, 0, 0, canvas.width, canvas.height);
                    canvas.toBlob(async (blob) => {
                        if (blob) {
                            try {
                                const base64 = await blobToBase64(blob);
                                resolve(base64);
                            } catch (e) {
                                reject(e);
                            }
                        } else {
                            reject('Canvas toBlob returned null');
                        }
                    }, 'image/jpeg');
                } else {
                    reject('Could not get canvas context');
                }
            } else {
                reject('Video or canvas ref not available');
            }
        });
    }, []);

    const handleIdentifyBuilding = useCallback(async () => {
        if (!ai.current) return 'API key not configured.';
        try {
            const imageBase64 = await captureFrameAsBase64();
            const response = await ai.current.models.generateContent({
                model: 'gemini-2.5-pro',
                contents: {
                    parts: [
                        { text: `Based on this image and my location, what is this building? My location is latitude: ${userLocation?.latitude}, longitude: ${userLocation?.longitude}.` },
                        { inlineData: { mimeType: 'image/jpeg', data: imageBase64 } }
                    ]
                },
                config: {
                    tools: [{ googleMaps: {} }]
                }
            });
            return response.text;
        } catch (e) {
            console.error('Error identifying building:', e);
            return 'Sorry, I was unable to identify the building.';
        }
    }, [captureFrameAsBase64, userLocation]);

    const handleTransformBuilding = useCallback(async (style: string) => {
        if (!ai.current) return 'API key not configured.';
        try {
            setAppState(AppState.PROCESSING);
            const imageBase64 = await captureFrameAsBase64();
            const response = await ai.current.models.generateContent({
                model: 'gemini-2.5-flash-image',
                contents: {
                    parts: [
                        { text: `Transform the building in this image to look like it's in a ${style} architectural style. Overlay this transformation onto the original image.` },
                        { inlineData: { mimeType: 'image/jpeg', data: imageBase64 } }
                    ],
                },
                config: {
                    responseModalities: [Modality.IMAGE],
                },
            });

            const generatedPart = response.candidates?.[0]?.content?.parts.find(p => p.inlineData);
            if (generatedPart?.inlineData) {
                setGeneratedImage(`data:${generatedPart.inlineData.mimeType};base64,${generatedPart.inlineData.data}`);
                return `Here is the building in the ${style} style. What do you think?`;
            }
            return `I couldn't generate the image in the ${style} style.`;
        } catch (e) {
            console.error('Error transforming building:', e);
            setGeneratedImage(null);
            return 'Sorry, I was unable to transform the building.';
        } finally {
            setAppState(AppState.LISTENING);
        }
    }, [captureFrameAsBase64]);

    const handleExit = useCallback(() => {
        sessionPromiseRef.current?.then(s => s.close()).catch(e => console.error("Error closing session", e));
        sessionPromiseRef.current = null;

        if (scriptProcessorRef.current) {
            scriptProcessorRef.current.disconnect();
            scriptProcessorRef.current = null;
        }
        if (mediaStreamSourceRef.current) {
            mediaStreamSourceRef.current.disconnect();
            mediaStreamSourceRef.current = null;
        }

        if (inputAudioContextRef.current && inputAudioContextRef.current.state !== 'closed') {
            inputAudioContextRef.current.close().catch(e => console.error("Error closing input audio context", e));
        }
        inputAudioContextRef.current = null;

        if (outputAudioContextRef.current && outputAudioContextRef.current.state !== 'closed') {
            outputAudioContextRef.current.close().catch(e => console.error("Error closing output audio context", e));
        }
        outputAudioContextRef.current = null;
        
        if (videoRef.current && videoRef.current.srcObject) {
            const stream = videoRef.current.srcObject as MediaStream;
            stream.getTracks().forEach(track => track.stop());
            videoRef.current.srcObject = null;
        }
        
        audioSourcesRef.current.forEach(source => source.stop());
        audioSourcesRef.current.clear();
        nextAudioStartTimeRef.current = 0;

        setAppState(AppState.IDLE);
        setGeneratedImage(null);
        setTranscript('');
        setError(null);
    }, []);

    const startSession = useCallback(async () => {
        if (!ai.current) {
            setError('Gemini API key not configured.');
            setAppState(AppState.ERROR);
            return;
        }

        setAppState(AppState.INITIALIZING);
        setError(null);

        try {
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            if (videoRef.current) {
                videoRef.current.srcObject = await navigator.mediaDevices.getUserMedia({ video: true });
                videoRef.current.play();
            }

            navigator.geolocation.getCurrentPosition(
                (position) => {
                    setUserLocation({
                        latitude: position.coords.latitude,
                        longitude: position.coords.longitude,
                    });
                },
                (err) => {
                    console.error('Geolocation error:', err);
                    setError('Could not get location. Please enable location services.');
                }
            );

            inputAudioContextRef.current = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 16000 });
            outputAudioContextRef.current = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 24000 });

            const identifyBuildingFunc: FunctionDeclaration = {
                name: 'identify_building',
                description: 'Identifies the building the user is looking at using the camera feed and location data.',
                parameters: { type: Type.OBJECT, properties: {} }
            };

            const transformBuildingFunc: FunctionDeclaration = {
                name: 'transform_building_style',
                description: "Visually transforms the building in the camera feed to a specified architectural style.",
                parameters: {
                    type: Type.OBJECT,
                    properties: {
                        style: { type: Type.STRING, description: 'The target architectural style, e.g., "gothic", "art deco", "brutalist".' }
                    },
                    required: ['style']
                }
            };
            
            sessionPromiseRef.current = ai.current.live.connect({
                model: 'gemini-2.5-flash-native-audio-preview-09-2025',
                config: {
                    responseModalities: [Modality.AUDIO],
                    inputAudioTranscription: {},
                    systemInstruction: "You are 'Arquitexto Live', a friendly and knowledgeable architectural tour guide. Use the available functions to answer user questions about buildings and perform visual transformations.",
                    tools: [{ functionDeclarations: [identifyBuildingFunc, transformBuildingFunc] }]
                },
                callbacks: {
                    onopen: () => {
                        setAppState(AppState.LISTENING);
                        const source = inputAudioContextRef.current!.createMediaStreamSource(stream);
                        mediaStreamSourceRef.current = source;
                        const scriptProcessor = inputAudioContextRef.current!.createScriptProcessor(4096, 1, 1);
                        scriptProcessorRef.current = scriptProcessor;

                        scriptProcessor.onaudioprocess = (audioProcessingEvent) => {
                            const inputData = audioProcessingEvent.inputBuffer.getChannelData(0);
                            const pcmBlob: GenAI_Blob = {
                                data: encode(new Uint8Array(new Int16Array(inputData.map(x => x * 32768)).buffer)),
                                mimeType: 'audio/pcm;rate=16000',
                            };
                            sessionPromiseRef.current?.then((session) => {
                                session.sendRealtimeInput({ media: pcmBlob });
                            });
                        };
                        source.connect(scriptProcessor);
                        scriptProcessor.connect(inputAudioContextRef.current!.destination);
                    },
                    onmessage: async (message: LiveServerMessage) => {
                        if (message.serverContent?.inputTranscription) {
                            setTranscript(message.serverContent.inputTranscription.text);
                        }

                        if(message.toolCall?.functionCalls) {
                            for (const fc of message.toolCall.functionCalls) {
                                let result = '';
                                if(fc.name === 'identify_building') {
                                    result = await handleIdentifyBuilding();
                                } else if(fc.name === 'transform_building_style') {
                                    // Fix: Cast fc.args.style to string to resolve type error.
                                    result = await handleTransformBuilding(fc.args.style as string);
                                }
                                sessionPromiseRef.current?.then(session => {
                                    session.sendToolResponse({
                                        functionResponses: { id: fc.id, name: fc.name, response: { result } }
                                    });
                                });
                            }
                        }

                        const audioData = message.serverContent?.modelTurn?.parts?.[0]?.inlineData?.data;
                        if (audioData) {
                            setAppState(AppState.SPEAKING);
                            const audioCtx = outputAudioContextRef.current!;
                            const nextStartTime = Math.max(nextAudioStartTimeRef.current, audioCtx.currentTime);
                            nextAudioStartTimeRef.current = nextStartTime;

                            const audioBuffer = await decodeAudioData(decode(audioData), audioCtx, 24000, 1);
                            const source = audioCtx.createBufferSource();
                            source.buffer = audioBuffer;
                            source.connect(audioCtx.destination);

                            source.addEventListener('ended', () => {
                                audioSourcesRef.current.delete(source);
                                if (audioSourcesRef.current.size === 0) {
                                    setAppState(AppState.LISTENING);
                                    setTranscript('');
                                }
                            });

                            source.start(nextStartTime);
                            nextAudioStartTimeRef.current += audioBuffer.duration;
                            audioSourcesRef.current.add(source);
                        }
                    },
                    onclose: () => {
                        setAppState(AppState.IDLE);
                    },
                    onerror: (e) => {
                        console.error('Session error:', e);
                        setError('A session error occurred. Please restart.');
                        setAppState(AppState.ERROR);
                    },
                }
            });
        } catch (e) {
            console.error('Failed to start session:', e);
            setError('Failed to access camera/microphone. Please check permissions.');
            setAppState(AppState.ERROR);
        }
    }, [handleIdentifyBuilding, handleTransformBuilding]);
    
    useEffect(() => {
        return () => {
            handleExit();
        };
    }, [handleExit]);

    const renderStatus = () => {
        let text = '';
        let pulse = false;
        switch (appState) {
            case AppState.IDLE: text = 'Tap to start'; break;
            case AppState.INITIALIZING: text = 'Initializing...'; break;
            case AppState.LISTENING: text = transcript || 'Listening...'; pulse = true; break;
            case AppState.PROCESSING: text = 'Thinking...'; break;
            case AppState.SPEAKING: text = '...'; break;
            case AppState.ERROR: text = error || 'An error occurred'; break;
        }
        return (
            <div className="flex items-center justify-center space-x-4">
                <MicrophoneIcon className={`w-8 h-8 text-white ${pulse ? 'animate-pulse' : ''}`} />
                <p className="text-white text-xl font-medium truncate">{text}</p>
            </div>
        );
    };

    return (
        <div className="relative h-screen w-screen bg-black overflow-hidden">
            <div className="absolute top-0 left-0 right-0 p-4 z-20 flex justify-between items-center">
                <h1 className="text-white text-3xl font-bold" style={{ textShadow: '0 2px 4px rgba(0,0,0,0.7)' }}>
                    Arquitexto Live
                </h1>
                {(appState !== AppState.IDLE && appState !== AppState.ERROR) && (
                    <button
                        onClick={handleExit}
                        className="bg-red-600 text-white font-bold py-2 px-4 rounded-full text-lg shadow-lg hover:bg-red-700 transition-transform transform hover:scale-105"
                        aria-label="Exit App"
                    >
                        Salir
                    </button>
                )}
            </div>
            <video ref={videoRef} className="absolute top-0 left-0 w-full h-full object-cover z-0" />
            <canvas ref={canvasRef} className="hidden" />

            {generatedImage && (
                <div className="absolute inset-0 z-10 bg-black bg-opacity-50 flex items-center justify-center">
                    <img src={generatedImage} alt="Generated Building" className="max-w-full max-h-full object-contain" />
                    <button 
                        onClick={() => setGeneratedImage(null)} 
                        className="absolute top-4 right-4 text-white bg-black bg-opacity-50 rounded-full p-2 hover:bg-opacity-75 transition-colors z-20">
                        <CloseIcon className="w-8 h-8" />
                    </button>
                </div>
            )}

            {appState === AppState.IDLE || appState === AppState.ERROR ? (
                <div className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-black bg-opacity-60">
                    <button
                        onClick={startSession}
                        className="bg-blue-600 text-white font-bold py-4 px-8 rounded-full text-2xl shadow-lg hover:bg-blue-700 transition-transform transform hover:scale-105"
                    >
                        Start Tour
                    </button>
                    {appState === AppState.ERROR && <p className="text-red-400 mt-4">{error}</p>}
                </div>
            ) : (
                <>
                    <div className="absolute bottom-0 left-0 right-0 p-4 z-20 bg-gradient-to-t from-black via-black/80 to-transparent">
                        <div className="bg-black/50 backdrop-blur-sm rounded-full p-4 max-w-lg mx-auto">
                            {renderStatus()}
                        </div>
                    </div>
                </>
            )}
        </div>
    );
};

export default App;

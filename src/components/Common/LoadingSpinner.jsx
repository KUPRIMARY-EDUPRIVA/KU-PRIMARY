import React from 'react';

export default function LoadingSpinner({ fullScreen = false, text = 'Loading...' }) {
    return (
        <div
            className={`app-skeleton${fullScreen ? ' app-skeleton--fullscreen' : ''}`}
            role="status"
            aria-live="polite"
            aria-busy="true"
            aria-label={text}
        >
            <span className="app-skeleton__sr-only">{text}</span>
            <div className="app-skeleton__content" aria-hidden="true">
                <div className="app-skeleton__heading">
                    <div className="app-skeleton__block app-skeleton__title" />
                    <div className="app-skeleton__block app-skeleton__subtitle" />
                </div>
                <div className="app-skeleton__stats">
                    {[0, 1, 2, 3].map((item) => (
                        <div className="app-skeleton__card" key={item}>
                            <div className="app-skeleton__block app-skeleton__label" />
                            <div className="app-skeleton__block app-skeleton__value" />
                        </div>
                    ))}
                </div>
                <div className="app-skeleton__panel">
                    <div className="app-skeleton__block app-skeleton__section-title" />
                    <div className="app-skeleton__block app-skeleton__section-line" />
                    <div className="app-skeleton__table">
                        {[0, 1, 2, 3, 4].map((item) => (
                            <div className="app-skeleton__row" key={item}>
                                <span className="app-skeleton__block" />
                                <span className="app-skeleton__block" />
                                <span className="app-skeleton__block" />
                            </div>
                        ))}
                    </div>
                </div>
            </div>
            {text && <span className="app-skeleton__message">{text}</span>}
        </div>
    );
}

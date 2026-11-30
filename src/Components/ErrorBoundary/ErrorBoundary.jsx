import React, { Component } from "react";

// Catches errors thrown while rendering so the user sees a message and a way
// to recover, instead of React unmounting the whole tree to a blank white page.
class ErrorBoundary extends Component {
    constructor(props) {
        super(props);
        this.state = { hasError: false };
    }

    static getDerivedStateFromError() {
        return { hasError: true };
    }

    componentDidCatch(error, info) {
        console.error("Unhandled UI error: ", error, info);
    }

    render() {
        if (this.state.hasError) {
            return (
                <div style={{ padding: "40px", textAlign: "center" }}>
                    <h2>Something went wrong.</h2>
                    <p>The page ran into an unexpected error. Your uploaded files and processed results are not affected.</p>
                    <button className="ui secondary button" onClick={() => window.location.reload()}>
                        Reload page
                    </button>
                </div>
            );
        }
        return this.props.children;
    }
}

export default ErrorBoundary;

declare module "qrcode-terminal" {
    interface QROptions {
        small?: boolean;
    }
    function generate(text: string, opts?: QROptions, callback?: (qr: string) => void): void;
    export { generate };
}
